/**
 * 权限匹配逻辑测试
 * 覆盖 matchPermission / hasAdminPermission / hasAnyAdminPermission / hasAllAdminPermissions
 * 及 ** 超级通配符、group:* 分组通配符、精确匹配三种模式
 */

import { describe, expect, it } from "vitest";
import {
	ADMIN_PERMISSIONS,
	hasAdminPermission,
	hasAllAdminPermissions,
	hasAnyAdminPermission,
} from "#/permissions/admin-permissions";

/** 根据权限码从 ADMIN_PERMISSIONS 常量中查找对应的 AdminPermissionDef */
function findDef(code: string) {
	for (const def of Object.values(ADMIN_PERMISSIONS)) {
		if (def.code === code) return def;
	}
	throw new Error(`未找到权限定义: ${code}`);
}

// 以「字典」与「管理端角色」两组作为样例：分组通配符、精确匹配、跨组要求均能覆盖
const DICT_VIEW = findDef("dict:view");
const DICT_EDIT = findDef("dict:edit");
const ROLE_CREATE = findDef("admin-role:create");

describe("hasAdminPermission", () => {
	it("** 通配符命中", () => {
		expect(hasAdminPermission(["**"], DICT_VIEW)).toBe(true);
		expect(hasAdminPermission(["**"], findDef("admin:delete"))).toBe(true);
	});

	it("group:* 通配符命中", () => {
		expect(hasAdminPermission(["dict:*"], DICT_VIEW)).toBe(true);
		expect(hasAdminPermission(["dict:*"], DICT_EDIT)).toBe(true);
	});

	it("精确匹配命中", () => {
		expect(hasAdminPermission(["dict:view", "admin:edit"], DICT_VIEW)).toBe(
			true,
		);
	});

	it("无权限", () => {
		expect(hasAdminPermission(["dict:view"], findDef("admin:create"))).toBe(
			false,
		);
	});

	it("空权限数组", () => {
		expect(hasAdminPermission([], DICT_VIEW)).toBe(false);
	});

	it("含 ** 时忽略其他通配符", () => {
		expect(hasAdminPermission(["**"], ADMIN_PERMISSIONS.DASHBOARD_VIEW)).toBe(
			true,
		);
	});
});

describe("hasAnyAdminPermission", () => {
	const dictDefs = [DICT_VIEW, DICT_EDIT, findDef("dict:delete")];

	it("** 命中任一", () => {
		expect(hasAnyAdminPermission(["**"], dictDefs)).toBe(true);
	});

	it("group:* 覆盖其中至少一项", () => {
		expect(hasAnyAdminPermission(["dict:*"], dictDefs)).toBe(true);
	});

	it("至少一项精确命中", () => {
		expect(hasAnyAdminPermission(["dict:view", "admin:edit"], dictDefs)).toBe(
			true,
		);
	});

	it("全部不命中", () => {
		expect(hasAnyAdminPermission(["admin:view", "client:edit"], dictDefs)).toBe(
			false,
		);
	});

	it("空权限数组返回 false", () => {
		expect(hasAnyAdminPermission([], dictDefs)).toBe(false);
	});

	it("多个通配符同时存在", () => {
		const crossDefs = [DICT_VIEW, ROLE_CREATE];
		expect(hasAnyAdminPermission(["dict:*"], crossDefs)).toBe(true);
		expect(hasAnyAdminPermission(["admin-role:*"], crossDefs)).toBe(true);
		expect(hasAnyAdminPermission(["admin:*"], crossDefs)).toBe(false);
	});
});

describe("hasAllAdminPermissions", () => {
	const dictDefs = [DICT_VIEW, DICT_EDIT];
	const crossDefs = [DICT_VIEW, ROLE_CREATE];

	it("** 命中全部", () => {
		expect(hasAllAdminPermissions(["**"], dictDefs)).toBe(true);
		expect(hasAllAdminPermissions(["**"], crossDefs)).toBe(true);
	});

	it("group:* 覆盖全部同组权限", () => {
		expect(hasAllAdminPermissions(["dict:*"], dictDefs)).toBe(true);
	});

	it("group:* 覆盖不完整（跨组要求）", () => {
		expect(hasAllAdminPermissions(["dict:*"], crossDefs)).toBe(false);
	});

	it("全部精确命中", () => {
		expect(
			hasAllAdminPermissions(
				["dict:view", "dict:edit", "admin:edit"],
				dictDefs,
			),
		).toBe(true);
	});

	it("缺一项", () => {
		expect(hasAllAdminPermissions(["dict:view"], dictDefs)).toBe(false);
	});

	it("多个分组通配符覆盖跨组全部", () => {
		expect(hasAllAdminPermissions(["dict:*", "admin-role:*"], crossDefs)).toBe(
			true,
		);
	});

	it("空 required 数组始终为 true", () => {
		expect(hasAllAdminPermissions([], [])).toBe(true);
		expect(hasAllAdminPermissions(["**"], [])).toBe(true);
	});
});
