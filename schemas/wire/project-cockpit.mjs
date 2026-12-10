/** Schema-directed projection keeps internal domain fields out of cockpit HTTP responses. */

import schema from './cockpit.v1.schema.json' with { type: 'json' };
import { parseCockpitProjection } from './index.mjs';
import { parseTaskDetail } from './task-detail.mjs';

// Project domain records onto the public DTO. Never publish an object spread of
// a domain entity: its future fields must not silently become HTTP fields.
export function projectCockpitProjection(value) {
  const selected = select(schema, value);
  if (selected === invalid) throw new Error('COCKPIT_PROJECTION_INVALID');
  return parseCockpitProjection(selected);
}
/** ADR-375: project one complete Work view item onto the Task detail DTO, selecting only declared fields. */
export function projectTaskDetail(value, workItemId) {
  const item = select(schema.definitions.WorkHierarchyItem, value);
  if (item === invalid) throw new Error('TASK_DETAIL_INVALID');
  return parseTaskDetail({ item }, workItemId);
}
const invalid = Symbol('invalid');
// NFR-COMP-001: frozen PhaseProjection.items has an open item schema; its
// validateWorkItem semantic contract names the public fields. Select those
// fields explicitly so neither valid legacy cards nor private domain additions
// depend on copying an unconstrained object. Full validation still follows.
const legacyPhaseItemSelection = {
  type: 'object', properties: {
    id: true, phaseId: true, title: true, ownerRole: true, lifecycle: true,
    checks: { type: 'array', items: { type: 'object', properties: {
      id: true, name: true, required: true, outcome: true, effectiveOutcome: true,
      waiver: { type: 'object', properties: { reason: true, approvedBy: true, expiresAt: true } },
      evidenceRef: true, evidenceErased: true,
    } } },
    completion: { type: 'object', properties: { status: true, viaWaiver: true, unsatisfiedRequired: true } },
    overlays: { type: 'array', items: { type: 'object', properties: {
      kind: true, reason: true, elapsed: { type: 'object', properties: { minutes: true, asOf: true } },
    } } },
    percentComplete: true, channelId: true,
  },
};
/** Select declared fields recursively, choosing a matching union branch; the public parser performs full validation afterward. */
function select(rule, value) {
  if (rule === schema.definitions.PhaseProjection.properties.items.items) rule = legacyPhaseItemSelection;
  if (rule.$ref) return select(schema.definitions[decodeURIComponent(rule.$ref.slice('#/definitions/'.length))], value);
  if (rule.anyOf) {
    const { anyOf, ...common } = rule;
    for (const branch of anyOf) {
      const selected = select(combineSelectionRules(common, branch), value);
      if (selected !== invalid) return selected;
    }
    return invalid;
  }
  if ('const' in rule && rule.const !== value || rule.enum && !rule.enum.includes(value)) return invalid;
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const allowed = rule.type === undefined ? [] : [].concat(rule.type);
  if (allowed.length && !allowed.some(expected => expected === type || expected === 'integer' && Number.isSafeInteger(value))) return invalid;
  if (type === 'array') {
    const result = value.map(entry => select(rule.items, entry));
    return result.includes(invalid) ? invalid : result;
  }
  if (type === 'object') {
    if ((rule.required ?? []).some(key => value[key] === undefined)) return invalid;
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      const property = rule.properties?.[key] ?? rule.additionalProperties;
      if (!property) continue;
      const selected = property === true ? structuredClone(entry) : select(property, entry);
      if (selected === invalid) return invalid;
      Object.defineProperty(result, key, {value: selected, enumerable: true});
    }
    return result;
  }
  return value;
}

/** Union alternatives still share sibling fields: ADR-392's source identity requires mode beside paths or commitSha. */
function combineSelectionRules(common, branch) {
  if (common.$ref) {
    const { $ref, ...siblings } = common;
    common = combineSelectionRules(schema.definitions[decodeURIComponent($ref.slice('#/definitions/'.length))], siblings);
  }
  if (branch.$ref) {
    const { $ref, ...siblings } = branch;
    branch = combineSelectionRules(schema.definitions[decodeURIComponent($ref.slice('#/definitions/'.length))], siblings);
  }
  const combined = { ...common, ...branch };
  if (common.properties || branch.properties) {
    combined.properties = { ...common.properties, ...branch.properties };
    for (const key of Object.keys(common.properties ?? {})) {
      if (Object.hasOwn(branch.properties ?? {}, key)) {
        combined.properties[key] = combineSelectionRules(common.properties[key], branch.properties[key]);
      }
    }
  }
  if (common.required || branch.required) combined.required = [...new Set([...(common.required ?? []), ...(branch.required ?? [])])];
  return combined;
}
