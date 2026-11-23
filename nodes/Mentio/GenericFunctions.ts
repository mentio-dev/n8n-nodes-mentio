import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	IHookFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INode,
	IPollFunctions,
	IWebhookFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';

/** The error as n8n shows it best: a NodeApiError or NodeOperationError as is, anything else wrapped. */
export function toNodeError(node: INode, error: unknown): NodeApiError | NodeOperationError {
	if (error instanceof NodeApiError || error instanceof NodeOperationError) return error;
	if (statusOf(error) !== undefined) return new NodeApiError(node, error as JsonObject);
	return new NodeOperationError(node, error instanceof Error ? error : String(error));
}

export type MentioContext =
	| IExecuteFunctions
	| IHookFunctions
	| ILoadOptionsFunctions
	| IPollFunctions
	| IWebhookFunctions;

export const DEFAULT_BASE_URL = 'https://api.mentio.dev';

/** How far a signed delivery's timestamp may be from our clock. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** The base URL from the credential, without a trailing slash or a /v1. */
export async function baseUrl(ctx: MentioContext): Promise<string> {
	const credentials = await ctx.getCredentials('mentioApi');
	const raw =
		typeof credentials.baseUrl === 'string' && credentials.baseUrl.trim()
			? credentials.baseUrl
			: DEFAULT_BASE_URL;
	return raw.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
}

/** The HTTP status of a failed request, whatever shape n8n wrapped it in. */
export function statusOf(error: unknown): number | undefined {
	if (!error || typeof error !== 'object') return undefined;
	const e = error as {
		httpCode?: string | number;
		statusCode?: number;
		status?: number;
		response?: { status?: number; statusCode?: number };
		cause?: unknown;
	};
	const candidates = [
		e.httpCode,
		e.statusCode,
		e.status,
		e.response?.status,
		e.response?.statusCode,
	];
	for (const c of candidates) {
		const n = typeof c === 'string' ? Number(c) : c;
		if (typeof n === 'number' && Number.isInteger(n) && n >= 100 && n < 600) return n;
	}
	return e.cause && e.cause !== error ? statusOf(e.cause) : undefined;
}

/** Drops undefined, empty strings and empty lists, and joins lists with commas (the API reads a list parameter comma-separated). */
export function cleanQuery(query: IDataObject): IDataObject {
	const out: IDataObject = {};
	for (const [key, value] of Object.entries(query)) {
		if (value === undefined || value === null || value === '') continue;
		if (Array.isArray(value)) {
			const items = value.map((v) => String(v).trim()).filter(Boolean);
			if (items.length) out[key] = items.join(',');
			continue;
		}
		out[key] = value;
	}
	return out;
}

/** "a, b ,c" or ["a","b"] -> ["a","b","c"]. */
export function toList(value: unknown): string[] {
	if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
	if (typeof value === 'string')
		return value
			.split(',')
			.map((v) => v.trim())
			.filter(Boolean);
	return [];
}

export interface RequestExtras {
	idempotencyKey?: string;
}

export async function mentioApiRequest(
	this: MentioContext,
	method: IHttpRequestMethods,
	path: string,
	body?: IDataObject,
	qs?: IDataObject,
	extras: RequestExtras = {},
): Promise<IDataObject> {
	const headers: IDataObject = { Accept: 'application/json' };
	if (extras.idempotencyKey) headers['Idempotency-Key'] = extras.idempotencyKey;
	const options: IHttpRequestOptions = {
		method,
		url: `${await baseUrl(this)}${path}`,
		headers,
		json: true,
	};
	if (qs) {
		const cleaned = cleanQuery(qs);
		if (Object.keys(cleaned).length) options.qs = cleaned;
	}
	if (body !== undefined) options.body = body;
	try {
		const response = (await this.helpers.httpRequestWithAuthentication.call(
			this,
			'mentioApi',
			options,
		)) as IDataObject | undefined;
		return response ?? {};
	} catch (error) {
		throw new NodeApiError(this.getNode(), error as JsonObject, {
			message: mentioErrorMessage(error),
		});
	}
}

/** The API's own error message when the body carries one ({ error: { code, message } }). */
export function mentioErrorMessage(error: unknown): string | undefined {
	if (!error || typeof error !== 'object') return undefined;
	const e = error as {
		response?: { body?: unknown; data?: unknown };
		description?: unknown;
		cause?: unknown;
	};
	for (const body of [e.response?.body, e.response?.data]) {
		const parsed = typeof body === 'string' ? safeJson(body) : body;
		if (parsed && typeof parsed === 'object') {
			const inner = (parsed as { error?: { code?: unknown; message?: unknown } }).error;
			if (inner && typeof inner.message === 'string') {
				return typeof inner.code === 'string' ? `${inner.message} (${inner.code})` : inner.message;
			}
		}
	}
	return undefined;
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * Every page of a cursor list ({ data, nextCursor }), up to `max` items.
 * `max` undefined means every item.
 */
export async function mentioApiRequestAllItems(
	this: MentioContext,
	path: string,
	qs: IDataObject,
	max?: number,
): Promise<IDataObject[]> {
	const items: IDataObject[] = [];
	let cursor: string | undefined;
	do {
		const pageSize = max === undefined ? 100 : Math.min(100, max - items.length);
		const page = await mentioApiRequest.call(this, 'GET', path, undefined, {
			...qs,
			limit: pageSize,
			cursor,
		});
		const data = Array.isArray(page.data) ? (page.data as IDataObject[]) : [];
		items.push(...data);
		cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
		if (data.length === 0) break;
	} while (cursor && (max === undefined || items.length < max));
	return max === undefined ? items : items.slice(0, max);
}

/**
 * An Idempotency-Key that is the same for a retry of this node on this item
 * in this execution (n8n's Retry On Fail), and different for anything else.
 */
export function idempotencyKeyFor(
	ctx: IExecuteFunctions,
	itemIndex: number,
	operation: string,
): string | undefined {
	let executionId: string | undefined;
	try {
		executionId = ctx.getExecutionId();
	} catch {
		executionId = undefined;
	}
	if (!executionId) return undefined;
	const node = createHash('sha256')
		.update(ctx.getNode().id ?? ctx.getNode().name)
		.digest('hex')
		.slice(0, 16);
	return `n8n:${executionId}:${node}:${operation}:${itemIndex}`;
}

/**
 * Verifies X-Mentions-Signature-V2: `v2=` plus the hex HMAC-SHA256 of
 * `<X-Mentions-Timestamp>.<raw body>`, keyed with the channel secret, and a
 * timestamp within five minutes of `nowSeconds`.
 */
export function verifyMentioSignature(args: {
	rawBody: Buffer | string;
	timestamp: string | undefined;
	signature: string | undefined;
	secret: string;
	nowSeconds?: number;
}): boolean {
	const { rawBody, secret } = args;
	const timestamp = Number(args.timestamp);
	const signature = args.signature ?? '';
	const now = args.nowSeconds ?? Date.now() / 1000;
	if (
		!secret ||
		!Number.isInteger(timestamp) ||
		Math.abs(now - timestamp) > SIGNATURE_TOLERANCE_SECONDS
	)
		return false;
	const expected =
		'v2=' + createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
	const a = Buffer.from(expected);
	const b = Buffer.from(signature);
	return a.length === b.length && timingSafeEqual(a, b);
}

export function headerValue(headers: Record<string, unknown>, name: string): string | undefined {
	const value = headers[name.toLowerCase()];
	if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : undefined;
	return typeof value === 'string' ? value : undefined;
}

export const PLATFORM_OPTIONS = [
	{ name: 'App Store Reviews', value: 'appstore' },
	{ name: 'Bluesky', value: 'bluesky' },
	{ name: 'DEV', value: 'devto' },
	{ name: 'Facebook', value: 'facebook' },
	{ name: 'GitHub', value: 'github' },
	{ name: 'Google Play Reviews', value: 'googleplay' },
	{ name: 'Google Reviews (Maps)', value: 'googlemaps' },
	{ name: 'Hacker News', value: 'hackernews' },
	{ name: 'Instagram', value: 'instagram' },
	{ name: 'LinkedIn', value: 'linkedin' },
	{ name: 'Mastodon', value: 'mastodon' },
	{ name: 'News', value: 'news' },
	{ name: 'Podcasts', value: 'podcasts' },
	{ name: 'Reddit', value: 'reddit' },
	{ name: 'RSS Feeds', value: 'rss' },
	{ name: 'Stack Overflow', value: 'stackoverflow' },
	{ name: 'Threads', value: 'threads' },
	{ name: 'TikTok', value: 'tiktok' },
	{ name: 'Trustpilot', value: 'trustpilot' },
	{ name: 'X', value: 'x' },
	{ name: 'YouTube', value: 'youtube' },
];

export const SENTIMENT_OPTIONS = [
	{ name: 'Negative', value: 'negative' },
	{ name: 'Neutral', value: 'neutral' },
	{ name: 'Positive', value: 'positive' },
];

export const INTENT_OPTIONS = [
	{ name: 'Bug Report', value: 'bug_report' },
	{ name: 'Buy Intent', value: 'buy_intent' },
	{ name: 'Churn Intent', value: 'churn_intent' },
	{ name: 'Comparison', value: 'comparison' },
	{ name: 'Complaint', value: 'complaint' },
	{ name: 'Event', value: 'event' },
	{ name: 'Hiring', value: 'hiring' },
	{ name: 'Praise', value: 'praise' },
	{ name: 'Pricing', value: 'pricing' },
	{ name: 'Promotional', value: 'promotional' },
	{ name: 'Question', value: 'question' },
];

/** Account events the attention inbox opens; each is also a webhook event. */
export const ATTENTION_EVENT_OPTIONS = [
	{ name: 'Channel Failing', value: 'channel.failing' },
	{ name: 'Feed Failing', value: 'feed.failing' },
	{ name: 'Feed Recovered', value: 'feed.recovered' },
	{ name: 'Keyword Noisy', value: 'keyword.noisy' },
	{ name: 'Mention Spike', value: 'mention.spike' },
	{ name: 'Negative Sentiment Spike', value: 'sentiment.negative_spike' },
];

export const ACCOUNT_EVENT_OPTIONS = [
	{ name: 'Keyword Capped', value: 'keyword.capped' },
	{ name: 'Keyword Paused for Balance', value: 'keyword.paused_for_balance' },
	{ name: 'Keyword Resumed', value: 'keyword.resumed' },
	{ name: 'Wallet Low', value: 'wallet.low' },
	{ name: 'Wallet Paused', value: 'wallet.paused' },
	{ name: 'Wallet Resumed', value: 'wallet.resumed' },
];
