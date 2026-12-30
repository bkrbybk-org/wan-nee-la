export interface Env {
	DB: D1Database;
	ASSETS: Fetcher;
	CF_VERSION_METADATA: { id: string; tag: string; timestamp: string };
	ACCESS_TEAM_DOMAIN: string;
	ACCESS_AUD: string;
	DEV_AUTH_BYPASS: string;
	DEV_EMAIL: string;
	/**
	 * Access service tokens allowed to read the JSON feeds, by the name Access
	 * knows them by, comma-separated. Empty or absent means no machine may call
	 * this app at all — the safe default, and how it behaved before.
	 */
	SERVICE_TOKENS: string;
	/** `wrangler dev` only: with DEV_AUTH_BYPASS, act as this service token rather than a person. */
	DEV_SERVICE_TOKEN: string;
	/**
	 * Feature flag for the whole LINE channel. "1" turns it on; anything else,
	 * including the variable being absent, leaves it off.
	 *
	 * Fails closed on purpose. LINE bills a group push per member and posts
	 * into a company chat, so an unset variable must never be the thing that
	 * starts it sending.
	 */
	LINE_ENABLED: string;
	/** LINE Messaging API. Set with `wrangler secret put` — never in wrangler.jsonc. */
	LINE_CHANNEL_ACCESS_TOKEN: string;
	LINE_CHANNEL_SECRET: string;
	/** Optional pin. Normally the group id is captured by /line/webhook into app_config. */
	LINE_GROUP_ID: string;
	/**
	 * Web Push (VAPID). The public key is not a secret — it is handed to every
	 * browser that subscribes — so it lives in wrangler.jsonc. The private key
	 * is set with `wrangler secret put`; anyone holding it can push to every
	 * subscriber. Generate a pair with `node scripts/vapid-keys.mjs`.
	 */
	VAPID_PUBLIC_KEY: string;
	VAPID_PRIVATE_KEY: string;
	/** Contact for the push services, e.g. `mailto:ops@example.com`. */
	VAPID_SUBJECT: string;
}

export type Half = 'full' | 'am' | 'pm';
export type LeaveStatus = 'confirmed' | 'cancelled';

export interface User {
	email: string;
	display_name: string;
	is_admin: number;
	active: number;
	/** 0 = Sunday, 1 = Monday. Presentation only — see migrations/0003. */
	week_start: number;
	/** Interface language: 'en' or 'th'. */
	lang: string;
	created_at: string;
}

export interface LeaveType {
	id: number;
	code: string;
	label_th: string;
	label_en: string;
	color: string;
	default_days: number;
	counts_quota: number;
	sort_order: number;
	/**
	 * 0 = retired: no longer offered for new bookings, but its existing bookings
	 * keep rendering. Deleting a used type would hide them instead (migration 0011).
	 */
	active: number;
	/** Carry-over into the next year (src/domain/carry.ts): most days, 0 = none. */
	carry_max: number;
	/** The last month, 1-12, in which leave may start on carried days. */
	carry_until: number;
	/** The first year that receives any. */
	carry_from: number;
}

export interface LeaveRequest {
	id: string;
	user_email: string;
	leave_type_id: number;
	start_date: string;
	end_date: string;
	start_half: Half;
	end_half: Half;
	days_total: number;
	note: string | null;
	/**
	 * 1 = only the booker and admins may read the note; 0 = everyone can.
	 * Enforced in the repo and route layers, never left to a template.
	 */
	note_private: number;
	status: LeaveStatus;
	created_at: string;
	cancelled_at: string | null;
}

/** A leave row joined with the display fields the calendar and lists need. */
export interface LeaveEntry extends LeaveRequest {
	display_name: string;
	type_code: string;
	type_label_en: string;
	type_label_th: string;
	color: string;
}

export interface Quota {
	user_email: string;
	year: number;
	leave_type_id: number;
	days_allotted: number;
}

/** One row of the personal dashboard. */
export interface Balance {
	type: LeaveType;
	/** The year's own allowance, without what was carried in. */
	allotted: number;
	/** Days carried in from the year before that count now; 0 unless the type carries over. */
	carried: number;
	/** Those of them still to be used, and the last date leave may start on to use them. */
	carriedOpen: { days: number; until: string } | null;
	used: number;
	/** `allotted` + `carried` - `used`. */
	remaining: number;
}

export interface Holiday {
	date: string;
	label: string;
}
