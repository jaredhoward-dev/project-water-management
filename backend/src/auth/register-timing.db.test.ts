// Sign-up answers alike for a free and a taken address (auth/routes.ts /register, auth/accountMail.ts answerAlike;
// docs/security.md § Password reset, email verification and invites). A free address always gets a confirmation
// mail, while a taken one whose link a cooldown holds back (a forgot-password just before) gets none, so awaiting
// the send made the free address the slower answer: a timing oracle for who has an account. The send is started
// and never awaited now. Driven by a transport that never finishes: an answer that waited on it would hang.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LEGAL_VERSION } from '@water-management/engine/legal';
import type { Mail } from '../mail/transport.js';
import { anon, asOwner, signUp } from '../__tests__/helpers.js';

const hang = vi.hoisted(() => ({ on: false, started: [] as string[] }));

vi.mock('../mail/transport.js', async (importOriginal) => {
	const real = await importOriginal<typeof import('../mail/transport.js')>();
	return {
		...real,
		trySendMail: (mail: Mail) => {
			if (!hang.on) return real.trySendMail(mail);
			hang.started.push(mail.to);
			return new Promise<boolean>(() => {});
		}
	};
});

afterEach(() => {
	hang.on = false;
	hang.started = [];
});

const register = (email: string) =>
	anon('POST', '/auth/register', { email, password: 'correct horse', displayName: 'Timing', acceptTerms: LEGAL_VERSION });

describe('sign-up never waits on the email', () => {
	it('a free address answers 202 while its confirmation mail is still sending; the account is made', async () => {
		const email = `timing-${crypto.randomUUID()}@example.com`;
		hang.on = true;
		const res = await register(email);
		expect(res.status).toBe(202);
		// The mail was started, not skipped.
		expect(hang.started).toEqual([email]);
		expect(await asOwner('SELECT 1 FROM app_user WHERE email = $1', [email])).toHaveLength(1);
	});

	it('a taken address answers the same 202 while its mail is still sending (positive control: the mail started)', async () => {
		const u = await signUp('TimingTaken');
		hang.on = true;
		const res = await register(u.email);
		expect(res.status).toBe(202);
		expect(res.body).toEqual({ confirm: true, email: u.email });
		expect(hang.started).toEqual([u.email]);
	});
});
