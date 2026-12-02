import { describe, expect, it } from 'vitest';
import { hasRole, hasTeamRole, TEAM_ROLES } from './types';

describe('team roles', () => {
	it('offers viewer, analyst, member and admin, lowest first (the role pickers follow this order)', () => {
		expect(TEAM_ROLES).toEqual(['viewer', 'analyst', 'member', 'admin']);
	});

	it('hasTeamRole orders viewer < analyst < member < admin', () => {
		expect(hasTeamRole('viewer', 'viewer')).toBe(true);
		expect(hasTeamRole('viewer', 'analyst')).toBe(false);
		expect(hasTeamRole('analyst', 'viewer')).toBe(true);
		expect(hasTeamRole('analyst', 'member')).toBe(false);
		expect(hasTeamRole('viewer', 'member')).toBe(false);
		expect(hasTeamRole('member', 'member')).toBe(true);
		expect(hasTeamRole('member', 'admin')).toBe(false);
		expect(hasTeamRole('admin', 'member')).toBe(true);
	});

	it('never treats a missing or unknown team role as a member', () => {
		for (const role of [null, undefined, '', 'owner', 'editor', 'Member', 'constructor']) {
			expect(hasTeamRole(role, 'viewer')).toBe(false);
			expect(hasTeamRole(role, 'member')).toBe(false);
		}
	});
});

describe('hasRole (project roles)', () => {
	it('orders viewer < analyst < editor < owner', () => {
		expect(hasRole('viewer', 'editor')).toBe(false);
		// An analyst (issue #960) passes every viewer check and no editor one.
		expect(hasRole('analyst', 'viewer')).toBe(true);
		expect(hasRole('analyst', 'editor')).toBe(false);
		expect(hasRole('viewer', 'analyst')).toBe(false);
		expect(hasRole('editor', 'editor')).toBe(true);
		expect(hasRole('owner', 'editor')).toBe(true);
		expect(hasRole(null, 'viewer')).toBe(false);
	});
	// WP-2.1: a farmer ranks below viewer, so every workspace control hides from them.
	it('ranks farmer below viewer', () => {
		expect(hasRole('farmer', 'viewer')).toBe(false);
		expect(hasRole('farmer', 'farmer')).toBe(true);
		expect(hasRole('viewer', 'farmer')).toBe(true);
	});
});
