#!/usr/bin/env node
// make-app-permission contract version: 0.4.11
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { calls, closingIndex, codeMask as maskJavaScriptNonCode, declarations, identifier, skipTypeArguments, stripComments, unwrap } from './permission-source-expressions.mjs';
import { runtimeSignals } from './permission-runtime-signals.mjs';
import { navigationGate } from './permission-navigation-signals.mjs';
import { auditCreatePayloads, defaultCreateCalls } from './create-payload-signals.mjs';
import { auditScopedRouteFeedback } from './scoped-route-feedback-audit.mjs';
import { auditAdministratorFeedback } from './administrator-feedback-audit.mjs';
import { runAdministratorFeedbackConformance } from './administrator-feedback-conformance-suite.mjs';
import { auditReadOnlyWriteSurface, maskTypeDeclarations } from './readonly-write-surface-audit.mjs';
import { parsePermissionAuditConfig } from './permission-audit-config.mjs';

const USAGE = `Usage:
  node "<skill-dir>/scripts/audit-make-app-permission.mjs" "<project-root>" [--config <json-file>] [--feedback-adapter <host-module>]

Checks Make App single-app permission enforcement, including record operations and operation-specific field states. This is a static contract audit; it does not replace Service/UI tests.`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}

const positional = [];
let configFile;
let feedbackAdapter;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--config') {
    if (!args[i + 1] || configFile) failUsage('--config requires one JSON file');
    configFile = args[++i];
  } else if (args[i] === '--feedback-adapter') {
    if (!args[i + 1] || feedbackAdapter) failUsage('--feedback-adapter requires one host adapter module');
    feedbackAdapter = args[++i];
  } else if (args[i].startsWith('-')) failUsage(`Unknown audit option: ${args[i]}`);
  else positional.push(args[i]);
}
if (positional.length > 1) failUsage('Expected one project root');
const root = path.resolve(positional[0] || process.cwd());
if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) failUsage(`Project root does not exist or is not a directory: ${root}`);
const config = readConfig(configFile);
const readErrors = [];
const uiFiles = sourceRoots(config.uiRoots, ['apps/ui/src', 'apps/ui', 'ui/src', 'src']).flatMap(collectSourceFiles);
const sharedUiRuntimeFiles = config.sharedRoots
  ? sourceRoots(config.sharedRoots, []).flatMap(collectSourceFiles)
  : collectExistingSourceFiles(['apps/packages/permission-runtime/src', 'packages/permission-runtime/src']);
const uiRuntimeFiles = [...new Set([...uiFiles, ...sharedUiRuntimeFiles])].filter(isRuntimeSourceFile);
const serviceFiles = sourceRoots(config.serviceRoots, ['apps/service/src', 'apps/service', 'service/src', 'server/src']).flatMap(collectSourceFiles).filter(isRuntimeSourceFile);
const rawUiSources = uiRuntimeFiles.map(file => readFile(file));
const rawServiceSources = serviceFiles.map(file => readFile(file));
const uiRuntimeText = rawUiSources.map(normalizeSymbols).join('\n');
const serviceText = rawServiceSources.map(normalizeSymbols).join('\n');

const uiSources = rawUiSources.map(normalizeSymbols);
const signals = runtimeSignals(uiSources);
const failures = [];
const warnings = [];
const reviews = [];
const recordWriteMode = config.recordWriteMode ?? 'read-write';
let readOnlyStatus = 'NOT_REQUESTED';
let verifiedReadOnly = false;
let waiveWriteExistence = false;
let readOnlySummary;
let createSummary;

checkSourceRoots();
checkReadOnlyWriteSurface();
checkServiceContract();
checkUiContract();
await checkAdministratorFeedback();
warnings.push(...auditScopedRouteFeedback(uiRuntimeFiles.map((file, index) => ({
  file: path.relative(root, file), source: rawUiSources[index],
}))));

printResult();
process.exit(failures.length > 0 ? 1 : reviews.length > 0 ? 2 : 0);

function isExecutableCodeFile(file) {
  return /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte)$/i.test(file);
}

function stripAmbientDeclareStatements(code) {
  const mask = maskJavaScriptNonCode(code);
  const chars = code.split('');
  const blank = (start, end) => {
    for (let i = start; i < end; i++) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  };
  const declRe = /(?:^|[;\n}])([ \t]*(?:export[ \t]+)?declare[ \t]+(?:abstract[ \t]+)?(const|let|var|function|class|enum|namespace|module|global)\b)/g;
  for (const match of mask.matchAll(declRe)) {
    const start = match.index + match[0].length - match[1].length;
    const kind = match[2];
    const isBlockKind = ['class', 'enum', 'namespace', 'module', 'global'].includes(kind);
    const isFunctionKind = kind === 'function';
    let cursor = match.index + match[0].length;
    let depth = 0;
    let angleDepth = 0;
    let seenFunctionParams = false;
    let lineStart = start;
    let lastNonEmptyLine = '';
    while (cursor < mask.length) {
      const ch = mask[cursor];
      if (ch === '{') {
        const close = closingIndex(code, cursor);
        if (close >= 0) {
          cursor = close + 1;
          if (isBlockKind && depth === 0 && angleDepth === 0) break;
          continue;
        }
      }
      if ('(['.includes(ch)) {
        if (isFunctionKind && ch === '(' && depth === 0 && angleDepth === 0) seenFunctionParams = true;
        depth++;
      } else if (')]'.includes(ch)) depth = Math.max(0, depth - 1);
      else if (ch === '<' && mask[cursor + 1] !== '=' && mask[cursor + 1] !== '<') angleDepth++;
      else if (ch === '>' && mask[cursor - 1] !== '=' && angleDepth > 0) angleDepth--;
      else if (depth === 0 && angleDepth === 0 && ch === ';') {
        cursor++;
        break;
      } else if (depth === 0 && angleDepth === 0 && ch === '\n') {
        const currentLine = mask.slice(lineStart, cursor).trimEnd();
        if (currentLine.trim().length > 0) lastNonEmptyLine = currentLine;
        const rest = mask.slice(cursor + 1);
        const nextNonEmpty = rest.match(/^[ \t]*(?:\r?\n[ \t]*)*([^\r\n]*)/)?.[1]?.trimStart() ?? '';
        const stillIncompleteHeader = isBlockKind || (isFunctionKind && !seenFunctionParams);
        const continuesFromCurrent = /(?:[:=|&,<+?]|=>)$/.test(lastNonEmptyLine)
          || /(?:^|[^.\w$])(?:extends|implements|infer|keyof|typeof|readonly|unique|asserts|is|new|abstract|async|function|class|enum|namespace|module|global|const|let|var)$/.test(lastNonEmptyLine);
        const continuesOnNext = /^(?:[|&?:[\].>(]|\b(?:extends|implements|is)\b)/.test(nextNonEmpty);
        if (!stillIncompleteHeader && !continuesFromCurrent && !continuesOnNext) break;
        lineStart = cursor + 1;
      }
      cursor++;
    }
    blank(start, cursor);
  }
  return chars.join('');
}

function stripNonRuntimeTypeAndEmptyModuleSyntax(source, file) {
  let code = maskTypeDeclarations(stripComments(source ?? ''), file);
  code = stripAmbientDeclareStatements(code);
  // Strip type-only import/export statements (including `export type * from ...`), empty module markers, and directives
  code = code
    .replace(/\bimport\s+type\s+[\s\S]*?from\s*(['"])[^'"]+\1\s*;?/g, ' ')
    .replace(/\bimport\s*\{(?:\s*type\s+[^,}]+,?)+\s*\}\s*from\s*(['"])[^'"]+\1\s*;?/g, ' ')
    .replace(/\bexport\s+type\s+\*(?:\s+as\s+[A-Za-z_$][\w$]*)?\s+from\s*(['"])[^'"]+\1\s*;?/g, ' ')
    .replace(/\bexport\s+type\s*\{[^}]*\}(?:\s*from\s*(['"])[^'"]+\1)?\s*;?/g, ' ')
    .replace(/\bexport\s*\{(?:\s*type\s+[^,}]+,?)+\s*\}(?:\s*from\s*(['"])[^'"]+\1)?\s*;?/g, ' ')
    .replace(/\bexport\s*\{\s*\}\s*;?/g, ' ')
    .replace(/['"](?:use strict|use client|use server)['"]\s*;?/g, ' ')
    .replace(/[;\s]+/g, '');
  return code;
}

function hasExecutableSource(files, sources) {
  return files.some((file, index) =>
    isExecutableCodeFile(file)
    && stripNonRuntimeTypeAndEmptyModuleSyntax(sources[index] ?? '', file).length > 0);
}

function checkReadOnlyWriteSurface() {
  if (recordWriteMode !== 'read-only') return;
  const uiAppFiles = uiFiles.filter(isRuntimeSourceFile);
  const uiAppSources = uiAppFiles.map(file => rawUiSources[uiRuntimeFiles.indexOf(file)] ?? '');
  const hasUiRuntime = hasExecutableSource(uiAppFiles, uiAppSources);
  const hasServiceRuntime = hasExecutableSource(serviceFiles, rawServiceSources);
  if (!hasUiRuntime || !hasServiceRuntime || readErrors.length > 0) {
    readOnlyStatus = 'REJECTED_MISSING_SOURCE';
    readOnlySummary = 'record write mode: read-only REJECTED (missing, empty, or unreadable UI/Service runtime sources)';
    return;
  }
  // Always scan RAW production sources (never symbol-normalized UI text) so config.symbols
  // cannot mask mutation calls such as createRecord.
  const uiEntries = uiRuntimeFiles.map((file, index) => ({
    file: path.relative(root, file),
    source: rawUiSources[index],
  }));
  const serviceEntries = serviceFiles.map((file, index) => ({
    file: path.relative(root, file),
    source: rawServiceSources[index],
  }));
  const surface = auditReadOnlyWriteSurface(uiEntries, serviceEntries);
  readOnlyStatus = surface.status;
  if (surface.status === 'VERIFIED_READ_ONLY') {
    verifiedReadOnly = true;
    waiveWriteExistence = true;
    readOnlySummary = 'record write mode: read-only (verified zero business record write surfaces: ui=0, service=0)';
    return;
  }
  if (surface.status === 'UNPROVEN') {
    waiveWriteExistence = true;
    readOnlySummary = `record write mode: read-only UNPROVEN (unverified write candidates: ui=${surface.uiUnproven.length}, service=${surface.serviceUnproven.length}; review required — not a pass)`;
    for (const candidate of surface.unproven) {
      reviews.push(
        `read_only_write_surface_unproven: ${candidate.file}:${candidate.line}: ${candidate.detail}; cannot auto-verify read-only mode without proving this boundary does not write business records`,
      );
    }
    return;
  }
  readOnlySummary = `record write mode: read-only REJECTED (detected business record write surfaces: ui=${surface.uiFindings.length}, service=${surface.serviceFindings.length})`;
  for (const finding of surface.findings) {
    failures.push(
      `read_only_host_has_write_surface: ${finding.file}:${finding.line}: ${finding.detail}; strict read-only mode requires zero business-record write paths in UI and Service`,
    );
  }
}

async function checkAdministratorFeedback() {
  const result = auditAdministratorFeedback(uiRuntimeFiles.map(file => ({ file: path.relative(root, file), source: readFile(file) })));
  if (!result.detected && !feedbackAdapter) return;
  if (!feedbackAdapter) {
    failures.push(...result.failures);
    failures.push('administrator_feedback_behavior_missing: permission notices require --feedback-adapter <host-module>; source keywords or package verification cannot prove host contact wiring');
    return;
  }
  const absolute = path.resolve(root, feedbackAdapter);
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
    failures.push('administrator_feedback_adapter_missing: the configured host adapter must be an existing file');
    return;
  }
  try {
    const adapter = await import(pathToFileURL(absolute).href);
    if (typeof adapter.mountAdministratorFeedback !== 'function') throw new Error('export mountAdministratorFeedback from a thin production-UI adapter');
    const report = await runAdministratorFeedbackConformance(adapter.mountAdministratorFeedback);
    if (report.failures.length) {
      failures.push(...result.failures);
      failures.push(...report.failures.map(failure => `administrator_feedback_behavior_failed: ${failure}`));
    } else {
      console.log(`administrator feedback conformance: ${report.passed}/${report.total} passed`);
    }
  } catch (error) {
    failures.push(`administrator_feedback_adapter_invalid: ${error.message}`);
  }
}

function checkSourceRoots() {
  for (const err of readErrors) {
    failures.push(`source_file_unreadable: ${err}`);
  }
  const uiAppFiles = uiFiles.filter(isRuntimeSourceFile);
  const uiAppSources = uiAppFiles.map(file => rawUiSources[uiRuntimeFiles.indexOf(file)] ?? '');
  if (uiAppFiles.length === 0 || !hasExecutableSource(uiAppFiles, uiAppSources)) {
    failures.push('no_ui_source: cannot find non-empty UI runtime source under apps/ui/src, apps/ui, ui/src, or src');
  }
  if (serviceFiles.length === 0 || !hasExecutableSource(serviceFiles, rawServiceSources)) {
    failures.push('no_service_source: single-app permission enforcement requires a non-empty Service proxy to Make IAM');
  }
}

function checkServiceContract() {
  if (!serviceText) return;

  if (!/principal\/permission/.test(serviceText)) {
    failures.push('service_permission_route_missing: Service must expose /principal/permission, normally /api/make/app/principal/permission');
  }
  if (!/\/api\/make\/app\b/.test(serviceText) && /principal\/permission/.test(serviceText)) {
    warnings.push('published_permission_prefix_not_obvious: could not find /api/make/app prefix for the published permission route');
  }
  if (!/\/iam\/v1\/principal\/permission/.test(serviceText)) {
    failures.push('iam_upstream_path_missing: Service must call Make IAM /iam/v1/principal/permission through make-gateway');
  }
  const iamUpstreamPaths = serviceText.matchAll(
    /(?:https?:\/\/[^/\s'"`]+)?(\/(?:api\/)?make\/iam\/v1\/principal\/permission)/g,
  );
  if ([...iamUpstreamPaths].some(([, upstreamPath]) => upstreamPath.startsWith('/make/'))) {
    failures.push('iam_upstream_wrong_make_scope: IAM principal permission must use /api/make/iam/v1/principal/permission, not /make/iam/v1/principal/permission');
  }
  if (/(?:makeIamGatewayScope|iamGatewayScope|IAM_SCOPE)\s*=\s*[`'"]\/make[`'"]/.test(serviceText)) {
    failures.push('iam_upstream_wrong_make_scope: IAM gateway scope must be /api/make, not /make');
  }
  if (!/\/api\/make\b/.test(serviceText) || !/(makeIamGatewayScope|IAM_SCOPE|gatewayScope|api\/make)/.test(serviceText)) {
    warnings.push('iam_api_make_scope_not_obvious: could not find an explicit /api/make scope for IAM upstream');
  }
  if (!/MakeService\.GetResource/.test(serviceText) || !/X-Make-Target/i.test(serviceText)) {
    failures.push('iam_target_header_missing: Service must send X-Make-Target: MakeService.GetResource');
  }
  if (!/meta\/app/.test(serviceText) || !/appKey/.test(serviceText)) {
    failures.push('app_scope_missing: Service must build scope make://<tenantId>/meta/app/<appKey>');
  }
  if (hasUpstreamPlatformPermissionFilter(serviceText)) {
    failures.push('upstream_platform_permission_filter: App-scoped IAM requests must not filter on make.platform.* permission keys');
  }
  if (/permissionKey\s+in\s+\[/.test(serviceText) && !/permissionKeys/.test(serviceText)) {
    warnings.push('permission_filter_maybe_defaulted: permissionKey filter found but no explicit permissionKeys option was detected');
  }
  if (!/(cookie|authorization)/i.test(serviceText)) {
    warnings.push('login_context_forwarding_not_obvious: could not find Cookie or Authorization forwarding in Service IAM code');
  }
  if (!/(x-forwarded-host|X-Forwarded-Host)/i.test(serviceText)) {
    warnings.push('forwarded_host_not_obvious: could not find forwarded host handling for gateway calls');
  }
  if (!waiveWriteExistence && !/createFields/.test(serviceText)) {
    failures.push('create_fields_contract_missing: Service schema normalization must preserve createFields independently from visible fields');
  }
  if (/createFields\s*:\s*[^,;\n]*(?:\?\?|\|\|)\s*(?:[^,;\n]*\.)?fields\b/.test(serviceText)) {
    failures.push('create_fields_fallback_to_visible_fields: missing createFields must be empty, not fall back to fields');
  }
}

function hasUpstreamPlatformPermissionFilter(source) {
  const platformPermissionKey = String.raw`['\"\x60]make\.platform(?:\.[^'\"\x60]+)?['\"\x60]`;
  const hasInlineFilter = new RegExp(
    String.raw`\bpermissionKeys?\s*:\s*\[[^\]]*${platformPermissionKey}`,
    's',
  ).test(source)
    || new RegExp(
      String.raw`\b(?:body|payload|request)\s*\.\s*permissionKeys?\s*=\s*\[[^\]]*${platformPermissionKey}`,
      's',
    ).test(source)
    || new RegExp(
      String.raw`\bpermissionKey\s+in\s+\[[^\]]*${platformPermissionKey}`,
      's',
    ).test(source);
  if (hasInlineFilter) return true;

  const platformPermissionAliases = [...source.matchAll(new RegExp(
    String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[[^\]]*${platformPermissionKey}`,
    'gs',
  ))].map((match) => match[1]);
  return platformPermissionAliases.some((alias) =>
    new RegExp(
      String.raw`\b(?:body|payload|request)\s*=\s*\{[^{}]{0,500}?\bpermissionKeys?\s*:\s*${alias}\b`,
      's',
    ).test(source)
    || new RegExp(
      String.raw`\b(?:body|payload|request)\s*\.\s*permissionKeys?\s*=\s*${alias}\b`,
      's',
    ).test(source));
}

function checkUiContract() {
  if (!uiRuntimeText) return;

  if (!/principal\/permission/.test(uiRuntimeText)) {
    failures.push('ui_permission_api_missing: UI must call the Service principal permission endpoint');
  }
  if (!/(PermissionProvider|MdmPermissionProvider)/.test(uiRuntimeText)) {
    failures.push('permission_provider_missing: UI must provide app-level permission context after auth');
  }
  if (!/refreshPermissions/.test(uiRuntimeText) && !signals.refresh) {
    failures.push('refresh_permissions_missing: UI must expose/use refreshPermissions for refresh-time reload');
  }
  checkProviderOrder();

  for (const key of waiveWriteExistence ? ['read'] : ['read', 'create', 'update', 'delete']) {
    if (!new RegExp(`data\\.record\\.${key}`).test(uiRuntimeText)) {
      failures.push(`operation_key_missing_${key}: UI permission model must include data.record.${key}`);
    }
  }
  if (!/meta\.entity\.read/.test(uiRuntimeText)) {
    failures.push('entity_metadata_permission_key_missing: UI permission model must include meta.entity.read for entity navigation and routes');
  }
  if (!/meta\.field\.read/.test(uiRuntimeText)) {
    failures.push('field_permission_key_missing_read: UI permission model must include meta.field.read');
  }

  if (!/(canUseEntityOperation|canUse.*Operation|has.*Permission)/.test(uiRuntimeText)) {
    failures.push('operation_helper_missing: UI must have a helper to evaluate entity operation permission');
  }
  if (!/(canReadEntityField|visibleFieldsForEntity|visibleFieldKeys|META_FIELD_READ|meta\.field\.read)/.test(uiRuntimeText)) {
    failures.push('field_visibility_helper_missing: UI must evaluate field visibility from meta.field.read');
  }
  if (!waiveWriteExistence && !/(canUpdateEntityField|editableFieldKeysForEntity|editableFieldNames|DATA_RECORD_UPDATE|data\.record\.update)/.test(uiRuntimeText)) {
    failures.push('field_edit_helper_missing: UI must evaluate field editability from the record operation and fieldAccess');
  }
  if (uiSources.flatMap(source => extractNamedFunctionSources(source, 'canUpdateEntityField')).some(hasMetadataUpdateCall)) {
    failures.push('business_field_edit_uses_metadata_update: business field edit must use the record update operation and its fieldAccess, without metadata fallback grants');
  }
  if (!waiveWriteExistence && !/(canCreateEntityField|creatableFieldKeysForEntity)/.test(uiRuntimeText)) {
    failures.push('create_field_permission_helper_missing: UI must evaluate create fields from data.record.create and createFields');
  }
  if (
    ['canUseEntityOperation', 'canCreateEntityField', 'canReadEntityField', 'canUpdateEntityField']
      .some((functionName) => namedFunctionAlwaysReturnsTrue(uiRuntimeText, functionName))
  ) {
    failures.push('permission_helper_unconditional_allow: permission helpers must evaluate current access instead of returning true unconditionally');
  }
  const stringificationFiles = findFieldAccessStateStringificationFiles(uiRuntimeFiles);
  if (stringificationFiles.length > 0) {
    failures.push(
      `field_access_state_stringified: validate fieldAccess members explicitly; preserve supported array semantics instead of coercing arrays to text (${stringificationFiles.join(', ')})`,
    );
  }
  const createFieldHelperSources = uiSources.flatMap(source => extractNamedFunctionSources(source, 'canCreateEntityField'));
  if ((!waiveWriteExistence || createFieldHelperSources.length > 0)
    && (createFieldHelperSources.length === 0 || !createFieldHelperSources.every(fn => hasNonDiagnosticPermissionKey(fn, /^(?:DATA_RECORD_CREATE|(['"`])data\.record\.create\1)$/)))) {
    failures.push('create_field_permission_key_missing: create-field permission must use data.record.create');
  }
  if (createFieldHelperSources.some(fn => hasNonDiagnosticPermissionKey(fn, /^(?:META_FIELD_(?:CREATE|UPDATE)|(['"`])meta\.field\.(?:create|update)\1)$/))) {
    failures.push('create_field_permission_uses_wrong_field_dimension: metadata field operations do not grant record creation');
  }
  if (!waiveWriteExistence && !/createFields/.test(uiRuntimeText)) {
    failures.push('create_fields_contract_missing: UI schema and create form must preserve and consume createFields');
  }
  if (/createFields\s*(?:\?\?\s*|\|\|\s*)(?:[^;\n]*\.)?fields\b/.test(uiRuntimeText)) {
    failures.push('create_fields_fallback_to_visible_fields: missing createFields must produce an empty create form');
  }
  if (hasEditableFieldsRuntimeConsumption(uiRuntimeText)) {
    failures.push('create_form_uses_editable_fields: create forms must use createFields, not editableFields');
  }
  if (/\b(?:createFormFields|writableFormFields)\s*=\s*(?:visibleFields|editableFields|updateEditableFields)\b/.test(uiRuntimeText)) {
    failures.push('create_form_uses_visible_fields: create form fields must derive from createFields, not visible/editable fields');
  }
  if (/\btarget\w*(?:Display)?Fields\s*=\s*[^;\n]*\bcreateFields\b/i.test(uiRuntimeText)) {
    failures.push('lookup_target_uses_create_fields: Lookup target display fields must come from visible fields, not target createFields');
  }
  if (hasRecordEntryEditableFieldCountGate(uiRuntimeText, {
    actionKeyPattern: '(?:create|new)',
    fieldOperationPattern: 'canCreate\\w*(?:Cell|Field)\\w*',
    jsxEntryPattern: 'onCreate',
    operationPattern: 'canCreate\\w*',
  })) {
    failures.push('create_entry_depends_on_editable_fields: create entry must depend on data.record.create only');
  }
  if (/\bonCreate\s*=\s*\{[^}]{0,1000}\b(?:creatable\w*|createFormFields|createSchemaFields)\s*\.\s*(?:length|size)/is.test(uiRuntimeText)) {
    failures.push('create_entry_depends_on_creatable_fields: create entry must depend on data.record.create only');
  }
  if (hasRecordEntryEditableFieldCountGate(uiRuntimeText, {
    actionKeyPattern: 'edit',
    fieldOperationPattern: '(?:canUpdate|canEdit)\\w*(?:Cell|Field)\\w*',
    jsxEntryPattern: 'onEdit',
    operationPattern: '(?:canUpdate\\w*|canEdit\\w*)',
  })) {
    failures.push('edit_entry_depends_on_editable_fields: edit entry must depend on data.record.update only');
  }
  if (!hasRouteGuardSignal(uiRuntimeText)) {
    failures.push('route_guard_missing: UI must block direct URL access to schema-missing objects and unauthorized fixed routes');
  }
  if (!hasEntityRouteGuardSignal(uiRuntimeText)) {
    failures.push('entity_route_not_gated_by_meta_entity_read: dynamic entity routes must require meta.entity.read');
  }
  if (!navigationGate(uiSources.map((source, index) => ({ source, file: uiRuntimeFiles[index] }))) && !signals.navigation) {
    failures.push('entity_navigation_not_gated_by_meta_entity_read: entity navigation must use meta.entity.read rather than data.record.read');
  }
  if (!hasReadGateSignal(uiRuntimeText)) {
    failures.push('read_gate_missing: list/detail loading must be gated by data.record.read');
  }
  if (hasRecordReadGatedTableHeaders(uiRuntimeText)) {
    failures.push('table_headers_tied_to_record_read: authorized columns must derive from meta.field.read; replace denied business content rather than emptying its columns');
  }
  if (!hasRecordRowsClearSignal(uiRuntimeText) && !signals.rows) {
    failures.push('record_rows_not_cleared_on_read_revoke: denied data.record.read must render an empty row set and clear cached record values');
  }
  if (!waiveWriteExistence) {
    if (!/DATA_RECORD_CREATE|data\.record\.create/.test(uiRuntimeText) || !/(onCreate|openCreate|canCreate)/.test(uiRuntimeText)) {
      failures.push('create_gate_missing: create entry/handler must be gated by create permission');
    }
    if (!/DATA_RECORD_UPDATE|data\.record\.update/.test(uiRuntimeText) || !/(onEdit|openEdit|canUpdate|onCellEditCommit)/.test(uiRuntimeText)) {
      failures.push('update_gate_missing: edit/cell edit must be gated by update permission');
    }
    if (!/DATA_RECORD_DELETE|data\.record\.delete/.test(uiRuntimeText) || !/(onDelete|deleteRecord|canDelete)/.test(uiRuntimeText)) {
      failures.push('delete_gate_missing: delete entry/handler must be gated by delete permission');
    }
    if (!/(filter.*Editable|editableFieldNames|editableFieldKeys|hiddenFields|formModel\.fields)/is.test(uiRuntimeText)) {
      failures.push('payload_field_filter_not_obvious: form/custom-page submit payload must filter unauthorized fields');
    }
    const createCalls = [...defaultCreateCalls.filter(call=>!config.createCalls?.some(configured=>configured.name === call.name)),...(config.createCalls ?? [])];
    const payloads = auditCreatePayloads(uiSources,createCalls);
    createSummary = `create calls: checked=${payloads.checked}; filtered=${payloads.checked - payloads.failures.length - payloads.reviews.length}; unproven=${payloads.failures.length}; review=${payloads.reviews.length}`;
    for (const call of config.createCalls ?? []) {
      if (!payloads.recognizedNames.includes(call.name)) failures.push(`configured_create_call_not_found: ${call.name} must identify an actual production call`);
    }
    if (!payloads.checked) {
      failures.push('create_call_not_recognized: no production create call was recognized; check source roots and configure createCalls for the actual create boundary before reviewing payload filtering');
    } else if (payloads.failures.length) {
      failures.push('create_payload_filter_not_obvious: the recognized create calls include payloads whose allowlisted source could not be proved locally');
      for (const call of payloads.failures) {
        const line = uiSources[call.fileIndex].slice(0,call.index).split('\n').length;
        failures.push(`create_payload_unverified_call: ${path.relative(root,uiRuntimeFiles[call.fileIndex])}:${line}: ${call.name}: payload argument[${call.argument}] (${call.origin})${call.property ? ` property ${call.property}` : ''} source unproven; raw inputs, imported builders and cross-callback sources require production-call evidence; this is not proof of an authorization defect`);
      }
    }
    for (const call of payloads.reviews) reviews.push(`create_payload_branch_requires_review: ${path.relative(root,uiRuntimeFiles[call.fileIndex])}: ${call.name} consumes a filtered payload plus an unproven branch or transform; verify its production inputs and outgoing fields with host tests`);
  }
  if (!/refreshPermissions[\s\S]{0,500}(refresh|loadPage|fetch|close)/.test(uiRuntimeText) && !signals.refresh) {
    warnings.push('refresh_order_not_obvious: could not prove refreshPermissions runs before data refresh or workspace close');
  }
  if (
    /refreshPermissions/.test(uiRuntimeText)
    && !signals.refresh
    && !/(?:refreshSchema|reloadSchema|invalidateSchema|clearSchema)\s*\(|(?:schemaGeneration|accessGeneration|permissionGeneration)\s*(?:\+\+|[+]?=|:)/.test(uiRuntimeText)
  ) {
    failures.push('permission_refresh_does_not_refresh_schema: permission refresh must invalidate or reload permission-trimmed schema');
  }
}

// Inspect actual non-diagnostic calls and comparisons; comments, console/logger logs,
// and built-in error messages cannot satisfy or trigger permission-key rules.
function stripDiagnosticCalls(source) {
  const executable = stripComments(source);
  const chars = executable.split('');
  for (const call of calls(executable, identifier + '(?:\\.' + identifier + ')*')) {
    if (/^(?:console|logger|log)\.(?:trace|debug|info|warn|error|log)$/.test(call.name)
      || /^(?:Error|TypeError|RangeError|SyntaxError|ReferenceError)$/.test(call.name)) {
      for (let i = call.index; i < call.end; i++) {
        if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
      }
    }
  }
  return chars.join('');
}

function blockScopePathAt(mask, index) {
  const stack = [];
  for (let i = 0; i < index; i++) {
    if (mask[i] === '{') stack.push(i);
    else if (mask[i] === '}' && stack.length > 0) stack.pop();
  }
  return stack;
}

function blockScopeContains(outer, inner) {
  return outer.length <= inner.length && outer.every((pos, idx) => inner[idx] === pos);
}

function hasNonDiagnosticPermissionKey(source, keyTokenRegex) {
  const cleaned = stripDiagnosticCalls(source);
  const code = maskJavaScriptNonCode(cleaned);

  // Collect all scoped `const|let|var` declarations (including shadowed inner block bindings & destructuring)
  // so `const k = 'data.record.create'; { const k = META_FIELD_READ; return check(..., k); }` fails closed!
  const scopedDecls = [];
  for (const match of code.matchAll(new RegExp(`\\b(const|let|var)\\s+(${identifier})\\b`, 'g'))) {
    let cursor = match.index + match[0].length;
    while (cursor < code.length && /\s/.test(code[cursor])) cursor++;
    if (code[cursor] === ':') {
      cursor++;
      let depth = 0;
      while (cursor < code.length) {
        const ch = code[cursor];
        if ('([{<'.includes(ch)) depth++;
        else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
        else if (ch === '>' && code[cursor - 1] !== '=') depth = Math.max(0, depth - 1);
        else if (depth === 0 && ch === '=' && code[cursor + 1] !== '=' && code[cursor + 1] !== '>') break;
        else if (depth === 0 && ch === ';') break;
        cursor++;
      }
    }
    if (code[cursor] !== '=' || code[cursor + 1] === '=' || code[cursor + 1] === '>') {
      scopedDecls.push({
        kind: match[1],
        name: match[2],
        rhs: '',
        index: match.index,
        end: cursor,
        scope: blockScopePathAt(code, match.index),
      });
      continue;
    }
    let rhsStart = cursor + 1;
    while (rhsStart < cleaned.length && /[ \t]/.test(cleaned[rhsStart])) rhsStart++;
    let depth = 0;
    let end = rhsStart;
    while (end < code.length) {
      const ch = code[end];
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && (ch === ';' || ch === '\n')) break;
      end++;
    }
    scopedDecls.push({
      kind: match[1],
      name: match[2],
      rhs: unwrap(cleaned.slice(rhsStart, end)),
      index: match.index,
      end,
      scope: blockScopePathAt(code, match.index),
    });
  }
  for (const match of code.matchAll(/\b(const|let|var)\s*([{[ ])/g)) {
    let open = match.index + match[0].length - 1;
    while (open < code.length && /\s/.test(code[open])) open++;
    if (code[open] !== '{' && code[open] !== '[') continue;
    const close = closingIndex(cleaned, open);
    if (close < 0) continue;
    const patMask = code.slice(open + 1, close);
    const scope = blockScopePathAt(code, match.index);
    for (const idMatch of patMask.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
      const after = patMask.slice(idMatch.index + idMatch[0].length).trimStart();
      if (after.startsWith(':')) continue;
      scopedDecls.push({ kind: match[1], name: idMatch[0], rhs: '', index: match.index, end: close + 1, scope });
    }
  }
  scopedDecls.sort((a, b) => a.index - b.index);

  // Also collect inner arrow/function parameter shadows so `(k) => check(a, e, f, k)` cannot inherit outer `const k = 'data.record.create'`!
  const innerParamScopes = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] !== '(') continue;
    const before = code.slice(Math.max(0, i - 24), i);
    if (/\b(?:if|while|for|switch|return|throw|new)\s*$/.test(before)) continue;
    const close = closingIndex(cleaned, i);
    if (close < 0) continue;
    const tail = code.slice(close + 1);
    let bodyStart = -1;
    let bodyEnd = -1;
    const arrow = tail.match(/^\s*(?::\s*[^;={\n]{1,80})?=>\s*/);
    if (arrow) {
      const after = close + 1 + arrow[0].length;
      if (code[after] === '{') {
        const end = closingIndex(cleaned, after);
        if (end >= 0) { bodyStart = after; bodyEnd = end + 1; }
      } else {
        bodyStart = after;
        let depth = 0;
        let end = after;
        while (end < code.length) {
          const ch = code[end];
          if ('([{'.includes(ch)) depth++;
          else if (')]}'.includes(ch)) { if (depth === 0) break; depth--; }
          else if (depth === 0 && (ch === ';' || ch === '\n' || ch === ',')) break;
          end++;
        }
        bodyEnd = end;
      }
    } else if (/\b(?:function|catch)\b/.test(before)) {
      const braceIdx = tail.indexOf('{');
      if (braceIdx >= 0 && braceIdx < 80) {
        const openB = close + 1 + braceIdx;
        const end = closingIndex(cleaned, openB);
        if (end >= 0) { bodyStart = openB; bodyEnd = end + 1; }
      }
    }
    if (bodyStart >= 0 && bodyEnd > bodyStart) {
      const paramNames = new Set();
      const paramMask = code.slice(i + 1, close);
      for (const m of paramMask.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
        const after = paramMask.slice(m.index + m[0].length).trimStart();
        if (after.startsWith(':') && paramMask.slice(0, m.index).includes('{')) continue;
        paramNames.add(m[0]);
      }
      if (paramNames.size > 0) innerParamScopes.push({ headerStart: i, bodyStart, bodyEnd, names: paramNames });
    }
  }
  for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*=>\s*/g)) {
    if (/\)\s*:\s*$/.test(code.slice(Math.max(0, m.index - 16), m.index))) continue;
    const after = m.index + m[0].length;
    let bodyEnd = after;
    if (code[after] === '{') {
      const end = closingIndex(cleaned, after);
      if (end >= 0) bodyEnd = end + 1;
    } else {
      let depth = 0;
      while (bodyEnd < code.length) {
        const ch = code[bodyEnd];
        if ('([{'.includes(ch)) depth++;
        else if (')]}'.includes(ch)) { if (depth === 0) break; depth--; }
        else if (depth === 0 && (ch === ';' || ch === '\n' || ch === ',')) break;
        bodyEnd++;
      }
    }
    if (bodyEnd > after) innerParamScopes.push({ headerStart: m.index, bodyStart: after, bodyEnd, names: new Set([m[1]]) });
  }

  const resolvesAliasToKey = (name, atPos, depth = 0) => {
    if (depth > 5) return false;
    const atScope = blockScopePathAt(code, atPos);
    const decl = scopedDecls
      .filter(d => d.name === name && d.end <= atPos && blockScopeContains(d.scope, atScope))
      .at(-1);
    if (!decl || decl.kind !== 'const' || !decl.rhs) return false;
    if (innerParamScopes.some(s => s.headerStart > decl.index && s.bodyStart <= atPos && atPos < s.bodyEnd && s.names.has(name))) {
      return false;
    }
    if (keyTokenRegex.test(decl.rhs)) return true;
    if (/^[A-Za-z_$][\w$]*$/.test(decl.rhs)) return resolvesAliasToKey(decl.rhs, decl.index, depth + 1);
    return false;
  };

  const matchesTokenOrAliasAt = (expr, exprAbsStart) => {
    const value = unwrap(expr);
    if (keyTokenRegex.test(value)) return true;
    const valueOffset = exprAbsStart + Math.max(0, expr.indexOf(value));
    if (/^[A-Za-z_$][\w$]*$/.test(value) && resolvesAliasToKey(value, valueOffset)) return true;
    // Also recognize token/alias nested in an argument container (e.g. `[DATA_RECORD_CREATE]` or `{ permissionKey: k }`),
    // resolving each identifier at its ACTUAL source position so nested callback params `(k) => ...` / `k => ...` shadow cleanly!
    const argMask = maskJavaScriptNonCode(value);
    for (const idMatch of argMask.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
      const after = argMask.slice(idMatch.index + idMatch[0].length);
      // Skip arrow parameter declarations (`k => ...`) and object property keys (`{ k: val }`)
      if (/^\s*=>/.test(after)) continue;
      const before = argMask.slice(0, idMatch.index);
      if (/^\s*:(?!:)/.test(after) && /[{,]\s*$/.test(before)) continue;
      // Skip parenthesized arrow/function parameter list headers (`(k) =>` / `function(k)`)
      const idAbsPos = valueOffset + idMatch.index;
      if (innerParamScopes.some(s => idAbsPos >= s.headerStart && idAbsPos < s.bodyStart)) continue;
      if (keyTokenRegex.test(idMatch[0]) || resolvesAliasToKey(idMatch[0], idAbsPos)) return true;
    }
    const litMatch = value.match(/(['"`])(data\.record\.create|meta\.field\.(?:create|update))\1/);
    return Boolean(litMatch && keyTokenRegex.test(litMatch[0]));
  };

  // 1. Direct non-diagnostic call arguments (excluding `function run(k)` and method shorthand `run(k) {` declarations!)
  if (calls(cleaned, identifier + '(?:\\.' + identifier + ')*').some(call => {
    if (/\bfunction\s*\*?\s+$/.test(code.slice(Math.max(0, call.index - 24), call.index))) return false;
    if (/^\s*(?::\s*[^={\n]{1,60})?\{/.test(code.slice(call.end))) return false;
    if (isDiagnosticCallArgument(code.slice(0, call.index))) return false;
    let argCursor = cleaned.indexOf('(', call.index) + 1;
    return call.args.some(arg => {
      const foundPos = argCursor > 0 ? cleaned.indexOf(arg, argCursor) : -1;
      const argAbsPos = foundPos >= 0 ? foundPos : call.index;
      if (foundPos >= 0) argCursor = foundPos + arg.length;
      return matchesTokenOrAliasAt(arg, argAbsPos);
    });
  })) {
    return true;
  }
  // 2. Non-diagnostic comparisons (`===`/`!==`/`==`/`!=`) or direct `return` expressions
  const consumedExprRe = /(?:===?|!==?|\breturn\b)\s*([A-Za-z_$][\w$]*|(['"`])(?:data\.record\.create|meta\.field\.(?:create|update))\2)|([A-Za-z_$][\w$]*|(['"`])(?:data\.record\.create|meta\.field\.(?:create|update))\4)\s*(?:===?|!==?)/g;
  for (const match of cleaned.matchAll(consumedExprRe)) {
    const token = match[1] ?? match[3];
    if (!token || isDiagnosticCallArgument(code.slice(0, match.index))) continue;
    // Ensure identifier tokens came from real code, not inside a string literal
    if (/^[A-Za-z_$]/.test(token) && code.slice(match.index, match.index + match[0].length).indexOf(token) < 0) continue;
    if (keyTokenRegex.test(token) || (/^[A-Za-z_$][\w$]*$/.test(token) && resolvesAliasToKey(token, match.index))) return true;
  }
  return false;
}

function hasMetadataUpdateCall(source) {
  const executable = stripComments(source);
  const code = maskJavaScriptNonCode(executable);
  return calls(executable, identifier + '(?:\\.' + identifier + ')*').some(call => {
    if (/^(?:console|logger|log)\.(?:trace|debug|info|warn|error|log)$/.test(call.name)
      || /^(?:Error|TypeError|RangeError|SyntaxError|ReferenceError)$/.test(call.name)
      || isDiagnosticCallArgument(code.slice(0, call.index))) return false;
    return call.args.some(argument => /^(?:META_FIELD_UPDATE|(['"`])meta\.field\.update\1)$/.test(unwrap(argument)));
  });
}

function namedFunctionUsesPermissionKey(sources, functionName, permissionKeyPattern) {
  return sources.flatMap(source => extractNamedFunctionSources(source, functionName)).some((source) =>
    permissionKeyPattern.test(source),
  );
}

function namedFunctionAlwaysReturnsTrue(text, functionName) {
  const escapedName = functionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(String.raw`\bfunction\s+${escapedName}\s*\([^)]*\)\s*\{\s*return\s+true\s*;?\s*\}`),
    new RegExp(String.raw`\b(?:const|let|var)\s+${escapedName}\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*true\s*;?`),
    new RegExp(String.raw`\b(?:const|let|var)\s+${escapedName}\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{\s*return\s+true\s*;?\s*\}`),
  ];

  return patterns.some((pattern) => pattern.test(text));
}

function findFieldAccessStateStringificationFiles(files) {
  return files.flatMap((file) => {
    const source = readFile(file);
    if (!isFieldAccessPermissionSource(source) || !hasFieldAccessStateStringification(source)) {
      return [];
    }
    return [path.relative(root, file)];
  });
}

function isFieldAccessPermissionSource(source) {
  return /\bfieldAccess\b/.test(source)
    && /(?:can(?:Create|Read|Update).*Field|canUseEntityField|evaluateField|resolveFieldPermission|normalizeFieldAccess)/.test(source);
}

function hasFieldAccessStateStringification(source) {
  const fieldAccessIdentifier = String.raw`(?:fieldAccess(?:Value|State|States)?|accessState(?:s)?|rawAccess(?:Value|State|States)?)`;
  const fieldAccessExpression = String.raw`(?:(?:[A-Za-z_$][\w$]*\s*(?:\?\.)?\s*\.\s*)?fieldAccess\b[^,;)\n]{0,100}|\b${fieldAccessIdentifier}\b)`;
  const directPatterns = [
    new RegExp(String.raw`\bString\s*\(\s*${fieldAccessExpression}`, 'i'),
    new RegExp(String.raw`\b(?:toText|asText|normalizeText|coerceText|stringifyValue)\s*\(\s*${fieldAccessExpression}`, 'i'),
    new RegExp(String.raw`\$\{\s*${fieldAccessExpression}[^}]*\}`, 'i'),
    new RegExp(String.raw`${fieldAccessExpression}\s*(?:\?\.)?\s*\.\s*(?:toString|join)\s*\(`, 'i'),
  ];
  const codeSource = maskJavaScriptNonCode(source);
  if (
    directPatterns.some((pattern) => (
      findPatternMatches(codeSource, pattern).some((match) => (
        !isDiagnosticCallArgument(codeSource.slice(0, match.index ?? 0))
      ))
    ))
  ) {
    return true;
  }

  const normalizationFunctionNames = new Set();
  const functionNamePattern = String.raw`([A-Za-z_$][\w$]*(?:Field_?Access|Access_?State)[\w$]*)`;
  const declarations = [
    new RegExp(String.raw`\bfunction\s+${functionNamePattern}\s*\(`, 'gi'),
    new RegExp(
      String.raw`\b(?:const|let|var)\s+${functionNamePattern}\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>`,
      'gi',
    ),
  ];
  for (const declaration of declarations) {
    for (const match of source.matchAll(declaration)) {
      normalizationFunctionNames.add(match[1]);
    }
  }

  return [...normalizationFunctionNames].some((functionName) => (
    extractNamedFunctionSources(source, functionName).some((functionSource) => (
      hasResultAffectingStateStringification(functionSource)
    ))
  ));
}

function hasResultAffectingStateStringification(functionSource) {
  const stateValue = String.raw`(?:value|input|rawValue|access)`;
  const patterns = [
    new RegExp(String.raw`\bString\s*\(\s*${stateValue}\b`, 'i'),
    new RegExp(
      String.raw`\b(?:toText|asText|normalizeText|coerceText|stringifyValue)\s*\(\s*${stateValue}\b`,
      'i',
    ),
    new RegExp(String.raw`\$\{\s*${stateValue}\b`, 'i'),
    new RegExp(
      String.raw`\b${stateValue}\s*(?:\?\.)?\s*\.\s*(?:toString|join)\s*\(`,
      'i',
    ),
  ];

  const codeSource = maskJavaScriptNonCode(functionSource);
  return patterns.some((pattern) => {
    return findPatternMatches(codeSource, pattern).some((match) => {
      const matchIndex = match.index ?? 0;
      const prefix = codeSource.slice(0, matchIndex);
      if (isReturnExpressionResult(prefix)) return true;
      if (isArrowExpressionResult(prefix)) return true;
      if (isInsideControlCondition(prefix)) return true;

      const assignedName = findAssignedName(prefix);
      if (assignedName && variableAffectsFunctionResult(codeSource, matchIndex, assignedName)) {
        return true;
      }

      const mutationTarget = findMutationTarget(prefix);
      return Boolean(
        mutationTarget
        && variableAffectsFunctionResult(codeSource, matchIndex, mutationTarget),
      );
    });
  });
}

function findPatternMatches(source, pattern) {
  const matcher = new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`);
  return [...source.matchAll(matcher)];
}

function isDiagnosticCallArgument(prefix) {
  return findOpenGroupingContexts(prefix).some((group) => (
    group.character === '('
    && /\b(?:console|logger|log|[A-Za-z_$][\w$]*(?:Logger|Log))\s*(?:\?\.)?\.\s*(?:trace|debug|info|warn|error|log)\s*$/is.test(
      group.beforeOpening,
    )
  ));
}

function isInsideControlCondition(prefix) {
  return findOpenGroupingContexts(prefix).some((group) => (
    group.character === '('
    && /\b(?:if|switch|while|for)\s*$/.test(group.beforeOpening)
  ));
}

function findOpenGroupingContexts(prefix) {
  const source = maskJavaScriptNonCode(prefix);
  const closingToOpening = new Map([
    [')', '('],
    [']', '['],
    ['}', '{'],
  ]);
  const groupingStack = [];

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === '(' || character === '[' || character === '{') {
      groupingStack.push({
        character,
        beforeOpening: source.slice(0, index).trimEnd(),
      });
      continue;
    }

    const expectedOpening = closingToOpening.get(character);
    if (expectedOpening && groupingStack.at(-1)?.character === expectedOpening) {
      groupingStack.pop();
    }
  }

  return groupingStack;
}

function isReturnExpressionResult(prefix) {
  const returnMatches = [...prefix.matchAll(/\breturn\b/gi)];
  const lastReturn = returnMatches.at(-1);
  if (!lastReturn) return false;

  const resultMarker = '__QFEI_STATE_STRINGIFICATION__';
  const expressionPrefix = `${prefix.slice(
    (lastReturn.index ?? 0) + lastReturn[0].length,
  )}${resultMarker}`;
  const boundarySource = maskJavaScriptNonCode(expressionPrefix);
  const firstTokenIndex = boundarySource.search(/\S/);
  if (
    firstTokenIndex < 0
    || /[\r\n]/.test(boundarySource.slice(0, firstTokenIndex))
  ) {
    return false;
  }

  const closingToOpening = new Map([
    [')', '('],
    [']', '['],
    ['}', '{'],
  ]);
  const openingCharacters = new Set(closingToOpening.values());
  const groupingStack = [];

  for (let index = firstTokenIndex; index < boundarySource.length; index += 1) {
    const character = boundarySource[index];
    if (openingCharacters.has(character)) {
      groupingStack.push(character);
      continue;
    }
    const expectedOpening = closingToOpening.get(character);
    if (expectedOpening && groupingStack.at(-1) === expectedOpening) {
      groupingStack.pop();
      continue;
    }
    if (groupingStack.length > 0) continue;
    if (character === ';') return false;
    if (character !== '\n' && character !== '\r') continue;

    const nextIndex = character === '\r' && boundarySource[index + 1] === '\n'
      ? index + 2
      : index + 1;
    if (!expressionContinuesAcrossLine(boundarySource.slice(0, index), boundarySource.slice(nextIndex))) {
      return false;
    }
    index = nextIndex - 1;
  }

  return true;
}

function expressionContinuesAcrossLine(beforeLineBreak, afterLineBreak) {
  const before = beforeLineBreak.trimEnd();
  const after = afterLineBreak.trimStart();
  if (!before || !after) return false;

  if (/(?:\+\+|--)$/.test(before)) return false;
  if (
    /(?:=>|\?\?|\|\||&&|\*\*|===|!==|==|!=|<=|>=|<<|>>>?|[+\-*/%&|^<>=?:,.])$/.test(before)
    || /\b(?:as|satisfies|in|instanceof|new|typeof|void|delete|await|yield|keyof)$/.test(before)
  ) {
    return true;
  }

  if (/^(?:\+\+|--)/.test(after)) return false;
  return /^(?:\?\.|[.([`? :,]|\?\?|\|\||&&|\*\*|===|!==|==|!=|<=|>=|<<|>>>?|[+\-*/%&|^<>=]|(?:as|satisfies|in|instanceof)\b)/.test(
    after,
  );
}

function isArrowExpressionResult(prefix) {
  const arrowIndex = prefix.lastIndexOf('=>');
  if (arrowIndex < 0) return false;
  const expressionPrefix = prefix.slice(arrowIndex + 2).trimStart();
  return !expressionPrefix.startsWith('{');
}

function findAssignedName(prefix) {
  const declaration = prefix.match(
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]*$/s,
  );
  if (declaration) return declaration[1];

  const assignment = prefix.match(
    /(?:^|[;{}])\s*([A-Za-z_$][\w$]*)\s*=\s*[^;]*$/s,
  );
  return assignment?.[1] ?? null;
}

function findMutationTarget(prefix) {
  return prefix.match(
    /\b([A-Za-z_$][\w$]*)\s*(?:\?\.)?\s*\.\s*(?:push|unshift|splice)\s*\([^;]*$/s,
  )?.[1] ?? null;
}

function variableAffectsFunctionResult(functionSource, matchIndex, variableName) {
  const escapedName = variableName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const suffix = functionSource.slice(matchIndex);
  const returnUse = new RegExp(String.raw`\breturn\b[^;}]*(?:\b${escapedName}\b)`, 's');
  const branchUse = new RegExp(
    String.raw`\b(?:if|switch|while)\s*\([^)]*\b${escapedName}\b`,
    's',
  );
  return returnUse.test(suffix) || branchUse.test(suffix);
}

function hasEditableFieldsRuntimeConsumption(text) {
  const directDerivation = /\b(?:create\w*Fields|fieldsForCreate)\s*=\s*[^;\n]*(?:\.editableFields\b|\[['"]editableFields['"]\])/i;
  const passedToPermissionOrFormLogic = /(?:canCreateEntityField|creatableFieldKeysForEntity|buildCreate\w*)\s*\([^)]*(?:\.editableFields\b|\[['"]editableFields['"]\])/is;

  return directDerivation.test(text)
    || passedToPermissionOrFormLogic.test(text);
}

function extractNamedFunctionSources(text, functionName) {
  const escapedName = functionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declaration = new RegExp(
    String.raw`(?:function\s+${escapedName}\b|(?:const|let|var)\s+${escapedName}\b|(?:^|[{,;\n]\s*)(?:(?:public|private|protected|static|readonly|async)\s+)*${escapedName}\s*(?:\(|:\s*(?:async\s*)?(?:\(|[A-Za-z_$][\w$]*\s*=>|function\b)))`,
    'gm',
  );
  const sources = [];
  const code = maskJavaScriptNonCode(text);

  for (const match of code.matchAll(declaration)) {
    const matchStart = match.index ?? 0;
    const nameIndex = code.indexOf(functionName, matchStart);
    if (nameIndex < 0) continue;
    const prefix = code.slice(Math.max(0, nameIndex - 20), nameIndex);
    // Avoid matching call expressions like `return canCreateEntityField(...)`
    if (/(?:return|await|new|\.)\s*$/.test(prefix)) continue;

    // Advance past `=` / `:`, optional `async` / `function`, optional `<...>`, AND balanced `(...)`
    // parameter lists so destructured params like `canCreateEntityField({ access }, e, f) { ... }`
    // never mistake `{ access }` for the function body!
    let cursor = nameIndex + functionName.length;
    while (cursor < code.length && /\s/.test(code[cursor])) cursor++;
    if (code[cursor] === ':' && !/^\s*(?:async\s*)?(?:\(|[A-Za-z_$][\w$]*\s*=>|function\b)/.test(code.slice(cursor + 1))) {
      // Type annotation on `const fn: Type = ...` -> advance to `=`
      let depth = 0;
      while (cursor < code.length) {
        const ch = code[cursor];
        if ('([{<'.includes(ch)) depth++;
        else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
        else if (ch === '>' && code[cursor - 1] !== '=') depth = Math.max(0, depth - 1);
        else if (depth === 0 && ch === '=' && code[cursor + 1] !== '>' && code[cursor + 1] !== '=') break;
        cursor++;
      }
    }
    if (code[cursor] === '=' || code[cursor] === ':') {
      cursor++;
      while (cursor < code.length && /\s/.test(code[cursor])) cursor++;
    }
    const kwMatch = code.slice(cursor).match(/^(?:(?:async|function)\s+)+/);
    if (kwMatch) cursor += kwMatch[0].length;
    if (code[cursor] === '<') {
      const afterGeneric = skipTypeArguments(text, code, cursor);
      if (afterGeneric >= 0) {
        cursor = afterGeneric;
        while (cursor < code.length && /\s/.test(code[cursor])) cursor++;
      }
    }
    if (code[cursor] === '(') {
      const closeParen = closingIndex(text, cursor);
      if (closeParen < 0) continue;
      cursor = closeParen + 1;
    }

    const arrowIndex = code.indexOf('=>', cursor);
    const braceIndex = code.indexOf('{', cursor);
    const isArrow = arrowIndex >= 0 && (braceIndex < 0 || arrowIndex < braceIndex);

    if (isArrow) {
      const expressionStart = arrowIndex + 2;
      const firstCharacterIndex = code.slice(expressionStart).search(/\S/);
      const bodyStart = firstCharacterIndex < 0
        ? expressionStart
        : expressionStart + firstCharacterIndex;
      if (code[bodyStart] === '{') {
        const bodyEnd = findMatchingBraceEnd(code, bodyStart);
        sources.push(text.slice(nameIndex, bodyEnd));
      } else {
        const end = findArrowExpressionEnd(code, bodyStart);
        sources.push(text.slice(nameIndex, end));
      }
      continue;
    }

    if (braceIndex >= 0) {
      sources.push(text.slice(nameIndex, findMatchingBraceEnd(code, braceIndex)));
    }
  }

  return sources;
}

function findArrowExpressionEnd(code, start) {
  let depth = 0;
  for (let i = start; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return i;
      depth -= 1;
    } else if (depth === 0 && (ch === ';' || ch === ',')) {
      return i + 1;
    }
  }
  return code.length;
}

function findMatchingBraceEnd(text, openingIndex) {
  let depth = 0;
  for (let index = openingIndex; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    if (text[index] === '}') depth -= 1;
    if (depth === 0) return index + 1;
  }
  return text.length;
}

function checkProviderOrder() {
  const appFiles = uiRuntimeFiles.filter((file) => /(?:^|[/\\])App\.[jt]sx?$/.test(file));
  const appText = readJoined(appFiles) || uiRuntimeText;
  const authIndex = appText.search(/AuthGate|AuthProvider|useAuth/);
  const permissionIndex = appText.search(/PermissionProvider|MdmPermissionProvider/);
  const schemaIndex = appText.search(/SchemaProvider|MdmSchemaProvider/);
  const routerIndex = appText.search(/AppRouter|RouterProvider|Routes/);

  if (permissionIndex < 0) return;
  if (authIndex >= 0 && authIndex > permissionIndex) {
    failures.push('provider_order_wrong: PermissionProvider must mount inside/after auth');
  }
  if (schemaIndex >= 0 && schemaIndex < permissionIndex) {
    failures.push('provider_order_wrong: SchemaProvider must mount inside/after PermissionProvider');
  }
  if (routerIndex >= 0 && schemaIndex >= 0 && routerIndex < schemaIndex) {
    failures.push('provider_order_wrong: router should mount after schema and permission providers');
  }
}

function hasRouteGuardSignal(text) {
  return (
    /(findObjectByKey|schema\.(objects|entities)|objectsByKey|entitiesByKey)/.test(text)
    && /(objectKey|entityKey)/.test(text)
    && /(Result|Forbidden|forbidden|not[- ]?found|404|Navigate|redirect)/i.test(text)
  ) || (
    /(routeGuard|canEnterRoute|authorizedRoute|ProtectedRoute)/.test(text)
    && /(Permission|permission|schema)/.test(text)
  );
}

function hasEntityRouteGuardSignal(text) {
  const dynamicRouteFunctionNames = [
    'ObjectRoutePage',
    'EntityRoutePage',
  ];
  const routeGuardFunctionNames = [
    'SchemaObjectPage',
    'ObjectRouteGuard',
    'EntityRouteGuard',
  ];
  const dynamicRouteSources = dynamicRouteFunctionNames.flatMap((functionName) => (
    extractNamedFunctionSources(text, functionName)
  ));
  const routeGuardSources = routeGuardFunctionNames.flatMap((functionName) => (
    extractNamedFunctionSources(text, functionName)
  ));
  const preferredRouteSources = dynamicRouteSources.length > 0
    ? dynamicRouteSources
    : routeGuardSources;
  const sources = preferredRouteSources.length > 0 ? preferredRouteSources : [text];
  const entityGateVariable = String.raw`(?:can|has)(?:View|Read|Access|Use)\w*(?:Entity|Object|Metadata)\w*`;
  const directGuard = new RegExp(
    String.raw`\bif\s*\(\s*!\s*can(?:UseEntityOperation|Use.*Operation|Has.*Permission)\([^)]*(?:META_ENTITY_READ|meta\.entity\.read)[^)]*\)\s*\)\s*(?:\{\s*)?return\s+<(?:Result|Forbidden|Navigate|Redirect)`,
    'is',
  );
  const variableGuard = new RegExp(
    String.raw`\b(?:const|let)\s+(${entityGateVariable})\s*=\s*can(?:UseEntityOperation|Use.*Operation|Has.*Permission)\([^;\n]*(?:META_ENTITY_READ|meta\.entity\.read)[^;\n]*;[\s\S]{0,240}\bif\s*\(\s*!\s*\1\s*\)\s*(?:\{\s*)?return\s+<(?:Result|Forbidden|Navigate|Redirect)`,
    'is',
  );
  const protectedRoute = new RegExp(
    String.raw`\breturn\s*(?:\(\s*)?<(?:ProtectedRoute|AuthorizedRoute|RouteGuard)\b(?=[^>]*\b(?:permissionKey|permission)\s*=\s*\{?[^>]*(?:META_ENTITY_READ|meta\.entity\.read))(?=[^>]*\b(?:entityKey|objectKey)\s*=\s*\{?[^>]*(?:object|entity)\s*\.\s*(?:entityKey|key))[^>]*>`,
    'is',
  );

  // A guard on an unrelated page must not cover a known dynamic route.
  return (preferredRouteSources.length === 0 && signals.route) || sources.some((source) => (
    directGuard.test(source)
      || variableGuard.test(source)
      || protectedRoute.test(source)
  ));
}

function hasReadGateSignal(text) {
  return (
    /(canRead|DATA_RECORD_READ|data\.record\.read)/.test(text)
    && /(enabled\s*:|onDataLoad=\{[^}]*\?|openDetail|fetchEntityRecord|fetch.*Detail)/s.test(text)
  );
}


function hasRecordReadGatedTableHeaders(text) {
  // Column authorization stays independent. Whole-content guards may unmount the table.
  const recordReadGate = String.raw`(?:can\w*(?:Read|View)\w*Record\w*|DATA_RECORD_READ|data\.record\.read)`;
  const visibleColumns = String.raw`(?:visible\w*(?:Fields|Columns|Headers)|fieldsFor(?:List|Table)|table\w*(?:Fields|Columns|Headers))`;
  const directColumnGate = new RegExp(
    `\\b(?:columns|fields|headers)\\s*=\\s*\\{[^}]{0,220}${recordReadGate}[^}]{0,220}${visibleColumns}|\\b(?:columns|fields|headers)\\s*=\\s*\\{[^}]{0,220}${visibleColumns}[^}]{0,220}${recordReadGate}`,
    'is',
  );
  const derivedColumnGate = new RegExp(
    `\\b(?:const|let)\\s+\\w*(?:Columns|Fields|Headers)\\w*\\s*=\\s*[^;\\n]*${recordReadGate}|\\b(?:const|let)\\s+\\w*(?:Columns|Fields|Headers)\\w*\\s*=\\s*[^;\\n]*${visibleColumns}[^;\\n]*${recordReadGate}`,
    'is',
  );

  return directColumnGate.test(text)
    || derivedColumnGate.test(text);
}

function hasRecordRowsClearSignal(text) {
  const recordReadGate = String.raw`(?:can\w*(?:Read|View)\w*Record\w*|DATA_RECORD_READ|data\.record\.read)`;
  const emptyRows = String.raw`(?:\[\s*\]|EMPTY_ROWS|emptyRows|noRows)`;
  const directTableRows = new RegExp(
    `<[^>]*(?:Table|Grid|Canvas)[^>]*\\b(?:rows|data|items|records)\\s*=\\s*\\{[^}]*${recordReadGate}[^}]*\\?[^}:]*(?:\\:\\s*${emptyRows})|<[^>]*(?:Table|Grid|Canvas)[^>]*\\b(?:rows|data|items|records)\\s*=\\s*\\{[^}]*${emptyRows}[^}]*\\:[^}]*${recordReadGate}`,
    'is',
  );
  const guardedRows = new RegExp(
    `\\b(?:const|let)\\s+(\\w*(?:Rows|Data|Items|Records)\\w*)\\s*=\\s*${recordReadGate}\\s*\\?[^;\\n]*\\:\\s*${emptyRows}`,
    'is',
  );
  const guardedRowsBoundToTable = [...text.matchAll(new RegExp(guardedRows.source, 'gi'))]
    .some((match) => {
      const rowsVariable = match[1];
      const escapedRowsVariable = rowsVariable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const tableConsumesRows = new RegExp(
        `<[^>]*(?:Table|Grid|Canvas)[^>]*\\b(?:rows|data|items|records)\\s*=\\s*\\{\\s*${escapedRowsVariable}\\s*\\}`,
        'is',
      );
      return tableConsumesRows.test(text);
    });
  const boundTableRowsCleared = hasBoundTableRowsClearSignal(text, recordReadGate, emptyRows);

  return directTableRows.test(text) || guardedRowsBoundToTable || boundTableRowsCleared;
}

function hasBoundTableRowsClearSignal(text, recordReadGate, emptyRows) {
  const tableRowsBinding = /<[^>]*(?:Table|Grid|Canvas)[^>]*\b(?:rows|data|items|records)\s*=\s*\{\s*([A-Za-z_$][\w$]*)(?:\s*\.\s*((?:rows|data|items|records)))?\s*\}/gi;

  return [...text.matchAll(tableRowsBinding)].some((match) => {
    const rowSource = match[1];
    const escapedRowSource = rowSource.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rowSourceHasProperty = Boolean(match[2]);
    const clearExpression = rowSourceHasProperty
      ? String.raw`\b${escapedRowSource}\s*(?:\?\.)?\.\s*(?:clear|reset)\s*\(`
      : String.raw`\b(?:set|clear|reset)${rowSource[0].toUpperCase()}${rowSource.slice(1)}\s*\(\s*${emptyRows}`;
    const guardedClear = new RegExp(
      String.raw`\bif\s*\(\s*!\s*${recordReadGate}\s*\)[\s\S]{0,180}${clearExpression}`,
      'is',
    );
    return guardedClear.test(text);
  });
}

function hasRecordEntryEditableFieldCountGate(text, {
  actionKeyPattern,
  fieldOperationPattern,
  jsxEntryPattern,
  operationPattern,
}) {
  const operation = String.raw`\(*\s*${operationPattern}\s*\)*`;
  const editableFieldCount = String.raw`(?:Boolean\s*\(\s*)?\(*\s*\w*editable\w*\s*\.\s*(?:length|size)(?:\s*>\s*0)?\s*\)*`;
  const operationThenFields = `${operation}\\s*&&\\s*${editableFieldCount}`;
  const fieldsThenOperation = `${editableFieldCount}\\s*&&\\s*${operation}`;
  const jsxEntry = new RegExp(
    String.raw`\b(?:${jsxEntryPattern})\s*=\s*\{([^}]{0,1000})\}`,
    'gi',
  );
  const actionKey = String.raw`\b(?:key|id|type)\s*:\s*['"](?:${actionKeyPattern})['"]`;
  const actionKeyMatcher = new RegExp(actionKey, 'i');
  const actionVisibility = /\b(?:visible|enabled)\s*:\s*([^,}]{0,500})/gi;

  for (const entry of text.matchAll(jsxEntry)) {
    if (hasRecordDirectGate(entry[1], {
      editableFieldCount,
      fieldOperationPattern,
      operationPattern,
    })) return true;
  }

  return extractDirectBraceBlocks(text).some((action) => {
    if (!actionKeyMatcher.test(action)) return false;
    for (const visibility of action.matchAll(actionVisibility)) {
      if (hasRecordDirectGate(visibility[1], {
        editableFieldCount,
        fieldOperationPattern,
        operationPattern,
      })) return true;
    }
    return false;
  });
}

function hasRecordDirectGate(expression, {
  editableFieldCount,
  fieldOperationPattern,
  operationPattern,
}) {
  const operation = String.raw`\(*\s*(${operationPattern})\s*\)*`;
  const fieldOperation = new RegExp(String.raw`^(?:${fieldOperationPattern})$`, 'i');
  const gatePatterns = [
    new RegExp(`${operation}\\s*&&\\s*${editableFieldCount}`, 'gi'),
    new RegExp(`${editableFieldCount}\\s*&&\\s*${operation}`, 'gi'),
  ];

  return gatePatterns.some((gatePattern) => (
    [...expression.matchAll(gatePattern)]
      .some((gate) => !fieldOperation.test(gate[1]))
  ));
}

function extractDirectBraceBlocks(text) {
  const blocks = [];
  const stack = [];
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    const nextCharacter = text[index + 1];

    if (lineComment) {
      if (character === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === '*' && nextCharacter === '/') {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === '/' && nextCharacter === '/') {
      lineComment = true;
      index += 1;
      continue;
    }
    if (character === '/' && nextCharacter === '*') {
      blockComment = true;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      continue;
    }
    if (character === '{') {
      stack.push({ children: [], start: index });
    } else if (character === '}' && stack.length > 0) {
      const block = stack.pop();
      blocks.push(readDirectBlockText(text, block, index + 1));
      if (stack.length > 0) {
        stack[stack.length - 1].children.push({
          end: index + 1,
          start: block.start,
        });
      }
    }
  }

  return blocks;
}

function readDirectBlockText(text, block, end) {
  const segments = [];
  let cursor = block.start;

  for (const child of block.children) {
    segments.push(text.slice(cursor, child.start), ' ');
    cursor = child.end;
  }
  segments.push(text.slice(cursor, end));

  return segments.join('');
}

function failUsage(message) {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

function firstExisting(candidates) {
  for (const candidate of candidates) {
    const absolute = path.join(root, candidate);
    if (fs.existsSync(absolute) && fs.statSync(absolute).isDirectory()) {
      return absolute;
    }
  }
  return null;
}

function collectExistingSourceFiles(candidates) {
  return candidates.flatMap((candidate) => {
    const absolute = path.join(root, candidate);
    return fs.existsSync(absolute) ? collectSourceFiles(absolute) : [];
  });
}

function collectSourceFiles(start) {
  if (!start) return [];
  const files = [];
  const stack = [start];
  while (stack.length > 0) {
    const current = stack.pop();
    let stat;
    try {
      stat = fs.statSync(current);
    } catch (error) {
      readErrors.push(`${path.relative(root, current)}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (stat.isDirectory()) {
      if (shouldSkipDir(path.basename(current))) continue;
      let children;
      try {
        children = fs.readdirSync(current);
      } catch (error) {
        readErrors.push(`${path.relative(root, current)}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      for (const child of children) {
        stack.push(path.join(current, child));
      }
      continue;
    }
    if (stat.isFile() && isSourceFile(current)) {
      files.push(current);
    }
  }
  return files.sort();
}

function shouldSkipDir(name) {
  return new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.turbo']).has(name);
}

function isSourceFile(file) {
  return /\.(?:[cm]?[jt]s|[jt]sx|json|html|vue|svelte)$/i.test(file);
}

function isRuntimeSourceFile(file) {
  const basename = path.basename(file);
  return !/\.d\.[cm]?ts$/i.test(basename)
    && !/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(basename)
    && !/\.(?:stories|story|mock|fixture)\.[cm]?[jt]sx?$/i.test(basename)
    && !/(?:^|[/\\])(?:__tests__|test|tests|__mocks__|mocks?|__fixtures__|fixtures?)(?:[/\\]|$)/i.test(file);
}

function readJoined(files) {
  return files.map(readFile).map(normalizeSymbols).join('\n');
}

function readFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    readErrors.push(`${path.relative(root, file)}: ${error instanceof Error ? error.message : String(error)}`);
    return '';
  }
}

function printResult() {
  console.log(`make-app-permission audit: ${root}`);
  console.log(`sources: ${uiRuntimeFiles.length} UI/shared, ${serviceFiles.length} Service${configFile ? '; explicit config' : ''}`);
  if (readOnlySummary) console.log(readOnlySummary);
  if (createSummary) console.log(createSummary);
  if (failures.length > 0) {
    console.log('status: FAIL');
    console.log('\nFailures:');
    for (const failure of failures) console.log(`- ${failure}`);
  } else if (reviews.length > 0) {
    console.log('status: REVIEW_REQUIRED');
  } else {
    console.log('status: PASS');
  }
  if (reviews.length > 0) {
    console.log('\nReview required (not an audit pass):');
    for (const review of reviews) console.log(`- ${review}`);
  }
  if (warnings.length > 0) {
    console.log('\nWarnings:');
    for (const warning of warnings) console.log(`- ${warning}`);
  }
}

function readConfig(file) {
  if (!file) return {};
  try {
    return parsePermissionAuditConfig(file, root);
  } catch (error) {
    failUsage(error instanceof Error ? error.message : String(error));
  }
}

function sourceRoots(configured, defaults) {
  if (!configured) return [firstExisting(defaults)].filter(Boolean);
  return configured.map(dir => {
    const absolute = path.resolve(root, dir);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isDirectory()) failUsage(`Configured source directory does not exist: ${dir}`);
    return absolute;
  });
}

function normalizeSymbols(source) {
  const aliases = new Map(Object.entries(config.symbols ?? {}).map(([role, name]) => [name, role]));
  // Replace code identifiers only. Literal permission keys and comments are unchanged.
  const code = maskJavaScriptNonCode(source);
  return source.replace(/[A-Za-z_$][\w$]*/g, (name, offset) =>
    aliases.has(name) && code.slice(offset, offset + name.length) === name ? aliases.get(name) : name);
}
