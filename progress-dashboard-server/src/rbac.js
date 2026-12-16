import { getCurrentLang, tr } from './i18n.js';

export const VALID_ROLES = ['super_admin', 'org_admin', 'dept_admin', 'employee'];

/**
 * Normalize historical role names into the 4-tier RBAC role enum.
 */
export function normalizeRole(role) {
  const raw = String(role || '').trim();
  if (raw === 'admin' || raw === 'super_admin') {
    return 'super_admin';
  }
  if (raw === 'org_admin' || raw === 'dept_admin' || raw === 'employee') {
    return raw;
  }
  return 'employee';
}

/**
 * Compute UI/API permission flags for a normalized role.
 */
export function buildUserPermissions(role) {
  const normalized = normalizeRole(role);
  return {
    can_manage_enterprises: normalized === 'super_admin',
    can_manage_org: normalized === 'super_admin' || normalized === 'org_admin',
    can_view_org_tree: true,
    is_personal_only: normalized === 'employee'
  };
}

/**
 * Build a human-readable scope badge label for the user's data visibility.
 */
export function buildScopeLabel({ role, enterprise_name, department_name }, lang = getCurrentLang()) {
  const normalized = normalizeRole(role);
  const entName = enterprise_name || tr('所属企业', 'Enterprise', lang);
  if (normalized === 'super_admin') {
    return tr('全平台 · 全部企业', 'All Enterprises · Platform-Wide', lang);
  }
  if (normalized === 'org_admin') {
    return tr(`${entName} · 全部门与成员`, `${entName} · All Departments & Members`, lang);
  }
  if (normalized === 'dept_admin') {
    return tr(
      `${entName} · 仅${department_name || '指定部门'}及下级部门`,
      `${entName} · ${department_name || 'Assigned Department'} & Sub-departments`,
      lang
    );
  }
  return tr(`${entName} · 仅个人数据`, `${entName} · Personal Data Only`, lang);
}

/**
 * Shape a database user row (joined with enterprise & department) into a safe public profile.
 */
export function enrichUserRecord(row) {
  if (!row) {
    return null;
  }
  const role = normalizeRole(row.role);
  const enterpriseId = row.enterprise_id || null;
  const enterpriseName = row.enterprise_name || null;
  const enterpriseSlug = row.enterprise_slug || null;
  const departmentId = row.department_id || null;
  const departmentName = row.department_name || null;

  return {
    id: Number(row.id ?? row.user_id ?? 0),
    username: row.username || '',
    display_name: row.display_name || row.username || '',
    role,
    enterprise_id: enterpriseId,
    enterprise_name: enterpriseName,
    enterprise_slug: enterpriseSlug,
    department_id: departmentId,
    department_name: departmentName,
    employee_id: row.employee_id || '',
    email: row.email || '',
    must_change_password: Boolean(row.must_change_password),
    scope_label: buildScopeLabel({
      role,
      enterprise_name: enterpriseName,
      department_name: departmentName
    }),
    permissions: buildUserPermissions(role)
  };
}

/**
 * Collect a department ID and all of its descendant department IDs and names within an enterprise.
 */
export function collectSubtreeDepartments(departments, rootDepartmentId) {
  if (!rootDepartmentId || !Array.isArray(departments) || departments.length === 0) {
    return { departmentIds: [], departmentNames: [] };
  }

  const byId = new Map();
  const childrenByParent = new Map();

  for (const dept of departments) {
    byId.set(dept.id, dept);
    const parentKey = dept.parent_id || '__root__';
    if (!childrenByParent.has(parentKey)) {
      childrenByParent.set(parentKey, []);
    }
    childrenByParent.get(parentKey).push(dept);
  }

  const root = byId.get(rootDepartmentId);
  if (!root) {
    return { departmentIds: [], departmentNames: [] };
  }

  const visited = new Set();
  const departmentIds = [];
  const departmentNames = [];
  const nameSet = new Set();
  const queue = [root];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current.id)) {
      continue;
    }
    visited.add(current.id);
    departmentIds.push(current.id);
    if (current.name && !nameSet.has(current.name)) {
      nameSet.add(current.name);
      departmentNames.push(current.name);
    }
    const kids = childrenByParent.get(current.id) || [];
    for (const child of kids) {
      if (!visited.has(child.id)) {
        queue.push(child);
      }
    }
  }

  return { departmentIds, departmentNames };
}

function resolveRequestedEnterpriseId(db, enterpriseId) {
  const requested = String(enterpriseId || '').trim();
  if (!requested) {
    return null;
  }
  const ent = db
    .prepare('SELECT id FROM enterprises WHERE id = ? OR slug = ? LIMIT 1')
    .get(requested, requested);
  return ent?.id || requested;
}

/**
 * Resolve row-level RBAC query scope for a user against SQLite org tables.
 */
export function resolveUserScope(db, user, { enterpriseId } = {}) {
  if (!user) {
    return {
      role: 'super_admin',
      enterpriseId: resolveRequestedEnterpriseId(db, enterpriseId),
      departmentIds: [],
      departmentNames: [],
      employeeIds: [],
      employeeId: '',
      employeeEmail: '',
      empty: false
    };
  }

  const role = normalizeRole(user.role);

  if (role === 'super_admin') {
    return {
      role: 'super_admin',
      enterpriseId: resolveRequestedEnterpriseId(db, enterpriseId),
      departmentIds: [],
      departmentNames: [],
      employeeIds: [],
      employeeId: '',
      employeeEmail: '',
      empty: false
    };
  }

  const lockedEnterpriseId = String(user.enterprise_id || '').trim();
  if (!lockedEnterpriseId) {
    return {
      role,
      enterpriseId: null,
      departmentIds: [],
      departmentNames: [],
      employeeIds: [],
      employeeId: '',
      employeeEmail: '',
      empty: true
    };
  }

  if (role === 'org_admin') {
    return {
      role: 'org_admin',
      enterpriseId: lockedEnterpriseId,
      departmentIds: [],
      departmentNames: [],
      employeeIds: [],
      employeeId: '',
      employeeEmail: '',
      empty: false
    };
  }

  if (role === 'dept_admin') {
    const deptId = String(user.department_id || '').trim();
    if (!deptId) {
      return {
        role: 'dept_admin',
        enterpriseId: lockedEnterpriseId,
        departmentIds: [],
        departmentNames: [],
        employeeIds: [],
        employeeId: '',
        employeeEmail: '',
        empty: true
      };
    }

    const depts = db
      .prepare('SELECT id, enterprise_id, parent_id, name FROM departments WHERE enterprise_id = ?')
      .all(lockedEnterpriseId);
    const { departmentIds, departmentNames } = collectSubtreeDepartments(depts, deptId);

    if (departmentIds.length === 0) {
      return {
        role: 'dept_admin',
        enterpriseId: lockedEnterpriseId,
        departmentIds: [],
        departmentNames: [],
        employeeIds: [],
        employeeId: '',
        employeeEmail: '',
        empty: true
      };
    }

    const placeholders = departmentIds.map(() => '?').join(', ');
    const empRows = db
      .prepare(
        `
        SELECT DISTINCT employee_id
        FROM admin_users
        WHERE enterprise_id = ? AND department_id IN (${placeholders}) AND employee_id != ''
      `
      )
      .all(lockedEnterpriseId, ...departmentIds);
    const employeeIds = empRows.map((r) => r.employee_id).filter(Boolean);

    return {
      role: 'dept_admin',
      enterpriseId: lockedEnterpriseId,
      departmentIds,
      departmentNames,
      employeeIds,
      employeeId: '',
      employeeEmail: '',
      empty: false
    };
  }

  // role === 'employee'
  const empId = String(user.employee_id || '').trim();
  const empEmail = String(user.email || '').trim();
  if (!empId && !empEmail) {
    return {
      role: 'employee',
      enterpriseId: lockedEnterpriseId,
      departmentIds: [],
      departmentNames: [],
      employeeIds: [],
      employeeId: '',
      employeeEmail: '',
      empty: true
    };
  }

  return {
    role: 'employee',
    enterpriseId: lockedEnterpriseId,
    departmentIds: [],
    departmentNames: [],
    employeeIds: [],
    employeeId: empId,
    employeeEmail: empEmail,
    empty: false
  };
}

/**
 * Compile a resolved RBAC scope object into a parameterized SQL WHERE predicate.
 */
export function buildScopeClause(scope, tableAlias = '') {
  const prefix = tableAlias ? `${tableAlias}.` : '';
  const col = (name) => `${prefix}${name}`;

  if (!scope) {
    return { sql: '1=1', params: [] };
  }

  if (scope.empty) {
    return { sql: '1=0', params: [] };
  }

  if (scope.role === 'super_admin') {
    if (scope.enterpriseId) {
      return { sql: `${col('enterprise_id')} = ?`, params: [scope.enterpriseId] };
    }
    return { sql: '1=1', params: [] };
  }

  if (scope.role === 'org_admin') {
    if (!scope.enterpriseId) {
      return { sql: '1=0', params: [] };
    }
    return { sql: `${col('enterprise_id')} = ?`, params: [scope.enterpriseId] };
  }

  if (scope.role === 'dept_admin') {
    if (!scope.enterpriseId || !Array.isArray(scope.departmentIds) || scope.departmentIds.length === 0) {
      return { sql: '1=0', params: [] };
    }

    const orParts = [];
    const params = [scope.enterpriseId];

    const deptPlaceholders = scope.departmentIds.map(() => '?').join(', ');
    orParts.push(`${col('department_id')} IN (${deptPlaceholders})`);
    params.push(...scope.departmentIds);

    if (Array.isArray(scope.departmentNames) && scope.departmentNames.length > 0) {
      const namePlaceholders = scope.departmentNames.map(() => '?').join(', ');
      orParts.push(`(${col('department_id')} = '' AND ${col('department')} IN (${namePlaceholders}))`);
      params.push(...scope.departmentNames);
    }

    if (Array.isArray(scope.employeeIds) && scope.employeeIds.length > 0) {
      const empPlaceholders = scope.employeeIds.map(() => '?').join(', ');
      orParts.push(`${col('employee_id')} IN (${empPlaceholders})`);
      params.push(...scope.employeeIds);
    }

    return {
      sql: `(${col('enterprise_id')} = ? AND (${orParts.join(' OR ')}))`,
      params
    };
  }

  // role === 'employee'
  if (!scope.enterpriseId) {
    return { sql: '1=0', params: [] };
  }
  if (scope.employeeId) {
    return {
      sql: `(${col('enterprise_id')} = ? AND ${col('employee_id')} = ?)`,
      params: [scope.enterpriseId, scope.employeeId]
    };
  }
  if (scope.employeeEmail) {
    return {
      sql: `(${col('enterprise_id')} = ? AND lower(${col('employee_email')}) = lower(?))`,
      params: [scope.enterpriseId, scope.employeeEmail]
    };
  }
  return { sql: '1=0', params: [] };
}

/**
 * Build a hierarchical department tree with members filtered to the caller's RBAC visibility.
 */
export function buildScopedOrgTree({ departments, users, viewer }) {
  const role = viewer ? normalizeRole(viewer.role) : 'super_admin';
  const sortedDepts = [...departments].sort(
    (a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0) || String(a.name).localeCompare(String(b.name))
  );

  const membersByDept = new Map();
  const unassigned = [];

  for (const u of users) {
    const safeMember = {
      id: Number(u.id),
      username: u.username,
      display_name: u.display_name,
      role: normalizeRole(u.role),
      enterprise_id: u.enterprise_id || null,
      department_id: u.department_id || null,
      employee_id: u.employee_id || '',
      email: u.email || ''
    };
    if (safeMember.department_id) {
      if (!membersByDept.has(safeMember.department_id)) {
        membersByDept.set(safeMember.department_id, []);
      }
      membersByDept.get(safeMember.department_id).push(safeMember);
    } else {
      unassigned.push(safeMember);
    }
  }

  const nodeMap = new Map();
  for (const d of sortedDepts) {
    const members = membersByDept.get(d.id) || [];
    nodeMap.set(d.id, {
      id: d.id,
      enterprise_id: d.enterprise_id,
      parent_id: d.parent_id || null,
      name: d.name,
      code: d.code || '',
      sort_order: Number(d.sort_order || 0),
      member_count: members.length,
      members,
      children: []
    });
  }

  const roots = [];
  for (const d of sortedDepts) {
    const node = nodeMap.get(d.id);
    if (d.parent_id && nodeMap.has(d.parent_id)) {
      nodeMap.get(d.parent_id).children.push(node);
    } else {
      roots.push(node);
    }
  }

  function recomputeMemberCounts(node) {
    let total = node.members.length;
    for (const child of node.children) {
      total += recomputeMemberCounts(child);
    }
    node.member_count = total;
    return total;
  }

  for (const root of roots) {
    recomputeMemberCounts(root);
  }

  if (role === 'dept_admin') {
    const targetId = viewer?.department_id;
    const subRoot = targetId ? nodeMap.get(targetId) : null;
    return {
      tree: subRoot ? [subRoot] : [],
      unassigned_members: []
    };
  }

  if (role === 'employee') {
    const selfId = Number(viewer?.id || 0);
    const selfDeptId = viewer?.department_id || null;

    if (!selfDeptId || !nodeMap.has(selfDeptId)) {
      const selfOnly = unassigned.filter((m) => m.id === selfId);
      return {
        tree: [],
        unassigned_members: selfOnly
      };
    }

    // Build path from root down to employee's own department; keep only self in members.
    const chain = [];
    const seen = new Set();
    let curId = selfDeptId;
    while (curId && nodeMap.has(curId) && !seen.has(curId)) {
      seen.add(curId);
      const orig = nodeMap.get(curId);
      const filteredMembers = curId === selfDeptId ? orig.members.filter((m) => m.id === selfId) : [];
      chain.unshift({
        id: orig.id,
        enterprise_id: orig.enterprise_id,
        parent_id: orig.parent_id,
        name: orig.name,
        code: orig.code,
        sort_order: orig.sort_order,
        member_count: filteredMembers.length,
        members: filteredMembers,
        children: []
      });
      curId = orig.parent_id;
    }

    for (let i = 0; i < chain.length - 1; i += 1) {
      chain[i].children = [chain[i + 1]];
    }
    if (chain.length > 0) {
      recomputeMemberCounts(chain[0]);
    }

    return {
      tree: chain.length > 0 ? [chain[0]] : [],
      unassigned_members: []
    };
  }

  return {
    tree: roots,
    unassigned_members: unassigned
  };
}
