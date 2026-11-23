import { createHmac } from 'crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	IHookFunctions,
	IPollFunctions,
	IWebhookFunctions,
} from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import {
	cleanQuery,
	statusOf,
	toList,
	verifyMentioSignature,
} from '../nodes/Mentio/GenericFunctions';
import { runOperation } from '../nodes/Mentio/Mentio.node';
import {
	isScored,
	MentioPollTrigger,
	selectNew,
} from '../nodes/MentioPollTrigger/MentioPollTrigger.node';
import {
	deliveryToItem,
	MentioTrigger,
	mentionRuleFilter,
	subscriptionName,
} from '../nodes/MentioTrigger/MentioTrigger.node';
import { fakeContext, httpError } from './fake';

const sub = (ctx: { staticData: IDataObject }) =>
	((ctx.staticData.subscriptions as Record<string, IDataObject> | undefined) ?? {}).production ??
	{};

const SECRET = 'whsec_test';
const sign = (body: string, ts: number, secret = SECRET) =>
	'v2=' + createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');

describe('verifyMentioSignature', () => {
	const body = JSON.stringify({ id: 'dlv_1', event: 'mention.matched', data: { id: 'mm_1' } });
	const now = 1_800_000_000;

	it('accepts the signature Mentio sends', () => {
		expect(
			verifyMentioSignature({
				rawBody: body,
				timestamp: String(now),
				signature: sign(body, now),
				secret: SECRET,
				nowSeconds: now + 10,
			}),
		).toBe(true);
	});
	it('refuses another secret, a changed body and a stale timestamp', () => {
		expect(
			verifyMentioSignature({
				rawBody: body,
				timestamp: String(now),
				signature: sign(body, now, 'other'),
				secret: SECRET,
				nowSeconds: now,
			}),
		).toBe(false);
		expect(
			verifyMentioSignature({
				rawBody: body + ' ',
				timestamp: String(now),
				signature: sign(body, now),
				secret: SECRET,
				nowSeconds: now,
			}),
		).toBe(false);
		expect(
			verifyMentioSignature({
				rawBody: body,
				timestamp: String(now),
				signature: sign(body, now),
				secret: SECRET,
				nowSeconds: now + 301,
			}),
		).toBe(false);
		expect(
			verifyMentioSignature({
				rawBody: body,
				timestamp: undefined,
				signature: sign(body, now),
				secret: SECRET,
				nowSeconds: now,
			}),
		).toBe(false);
		expect(
			verifyMentioSignature({
				rawBody: body,
				timestamp: String(now),
				signature: sign(body, now),
				secret: '',
				nowSeconds: now,
			}),
		).toBe(false);
	});
});

describe('helpers', () => {
	it('joins lists with commas and drops empties', () => {
		expect(cleanQuery({ a: ['x', ' y '], b: [], c: '', d: undefined, e: true, f: 0 })).toEqual({
			a: 'x,y',
			e: true,
			f: 0,
		});
		expect(toList('kw_1, kw_2,,')).toEqual(['kw_1', 'kw_2']);
	});
	it('reads the status off the shapes n8n throws', () => {
		expect(statusOf(httpError(404))).toBe(404);
		expect(statusOf({ response: { status: 502 } })).toBe(502);
		expect(statusOf(new Error('x'))).toBeUndefined();
	});
	it('builds rule filters and names', () => {
		expect(
			mentionRuleFilter({
				everyMatch: true,
				minRelevance: 80,
				keywordIds: ['kw_1'],
				platforms: [],
				sentiments: ['negative'],
				intents: [],
			}),
		).toEqual({
			minRelevance: 0,
			keywordIds: ['kw_1'],
			sentiments: ['negative'],
		});
		expect(
			mentionRuleFilter({
				everyMatch: false,
				minRelevance: 70,
				keywordIds: [],
				platforms: ['reddit'],
				sentiments: [],
				intents: ['buy_intent'],
			}),
		).toEqual({
			minRelevance: 70,
			platforms: ['reddit'],
			intents: ['buy_intent'],
		});
		expect(subscriptionName('x'.repeat(100)).length).toBe(80);
		expect(
			deliveryToItem({
				id: 'dlv_1',
				event: 'mention.matched',
				alert: { id: 'feed_1' },
				data: { id: 'mm_1' },
			}),
		).toEqual({
			id: 'mm_1',
			event: 'mention.matched',
			deliveryId: 'dlv_1',
			alert: { id: 'feed_1' },
		});
	});
});

describe('MentioTrigger webhook lifecycle', () => {
	const hooks = new MentioTrigger().webhookMethods.default;

	it('creates a channel then a rule on it, and remembers both', async () => {
		const ctx = fakeContext({
			params: {
				event: 'mention',
				everyMatch: false,
				filters: { platforms: ['reddit'], minRelevance: 60 },
			},
			respond: (call) => {
				if (call.method === 'POST' && call.url.endsWith('/v1/channels'))
					return { id: 'dest_1', kind: 'webhook', config: { url: 'u', secret: SECRET } };
				if (call.method === 'POST' && call.url.endsWith('/v1/alerts')) return { id: 'feed_1' };
				throw new Error(`unexpected ${call.method} ${call.url}`);
			},
		});
		await expect(hooks.create.call(ctx as unknown as IHookFunctions)).resolves.toBe(true);
		expect(ctx.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
			'POST https://api.example.test/v1/channels',
			'POST https://api.example.test/v1/alerts',
		]);
		expect(ctx.calls[0].body).toEqual({
			kind: 'webhook',
			url: 'https://n8n.example.test/webhook/abc/webhook',
			label: 'n8n: Route mentions',
		});
		expect(ctx.calls[1].body).toEqual({
			name: 'n8n: Route mentions',
			mode: 'instant',
			event: 'mention.matched',
			filter: { minRelevance: 60, platforms: ['reddit'] },
			channelIds: ['dest_1'],
		});
		expect(sub(ctx)).toMatchObject({
			channelId: 'dest_1',
			alertId: 'feed_1',
			secret: SECRET,
		});
	});

	it('subscribes an attention trigger with channel events and no rule', async () => {
		const ctx = fakeContext({
			params: { event: 'attention', attentionEvents: ['mention.spike'] },
			respond: () => ({ id: 'dest_2', config: { secret: SECRET } }),
		});
		await hooks.create.call(ctx as unknown as IHookFunctions);
		expect(ctx.calls).toHaveLength(1);
		expect(ctx.calls[0].body).toMatchObject({ kind: 'webhook', events: ['mention.spike'] });
		expect(sub(ctx).alertId).toBeUndefined();
	});

	it('removes the channel when the rule cannot be created', async () => {
		const ctx = fakeContext({
			params: { event: 'mention', filters: {} },
			respond: (call) => {
				if (call.method === 'POST' && call.url.endsWith('/v1/channels'))
					return { id: 'dest_3', config: { secret: SECRET } };
				if (call.method === 'POST')
					return httpError(400, { error: { code: 'validation_error', message: 'bad filter' } });
				return undefined;
			},
		});
		await expect(hooks.create.call(ctx as unknown as IHookFunctions)).rejects.toThrow();
		expect(ctx.calls.map((c) => `${c.method} ${c.url}`)).toContain(
			'DELETE https://api.example.test/v1/channels/dest_3',
		);
		expect(sub(ctx).channelId).toBeUndefined();
	});

	it('deletes rule and channel on deactivation, a 404 counting as gone', async () => {
		const ctx = fakeContext({
			staticData: {
				subscriptions: { production: { channelId: 'dest_1', alertId: 'feed_1', secret: SECRET } },
			},
			respond: (call) => (call.url.endsWith('feed_1') ? httpError(404) : undefined),
		});
		await expect(hooks.delete.call(ctx as unknown as IHookFunctions)).resolves.toBe(true);
		expect(ctx.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
			'DELETE https://api.example.test/v1/alerts/feed_1',
			'DELETE https://api.example.test/v1/channels/dest_1',
		]);
		expect(sub(ctx)).toEqual({});
	});

	it('testing an active workflow never reads or deletes the production subscription', async () => {
		const ctx = fakeContext({
			params: { event: 'mention' },
			webhookUrl: 'https://n8n.example.test/webhook-test/abc/webhook',
			staticData: {
				subscriptions: { production: { channelId: 'dest_1', alertId: 'feed_1', secret: SECRET } },
			},
			respond: () => {
				throw new Error('no call expected');
			},
		});
		await expect(hooks.checkExists.call(ctx as unknown as IHookFunctions)).resolves.toBe(false);
		expect(ctx.calls).toEqual([]);
		expect(sub(ctx)).toMatchObject({ channelId: 'dest_1', alertId: 'feed_1' });
	});

	it('a minimum relevance under the line is left out (it would deliver noise)', () => {
		expect(
			mentionRuleFilter({
				everyMatch: false,
				minRelevance: 30,
				keywordIds: [],
				platforms: [],
				sentiments: [],
				intents: [],
			}),
		).toEqual({});
	});

	it('checkExists: true for a live subscription, cleans up half of one', async () => {
		const live = fakeContext({
			params: { event: 'mention' },
			staticData: {
				subscriptions: { production: { channelId: 'dest_1', alertId: 'feed_1', secret: SECRET } },
			},
			respond: (call) =>
				call.url.includes('/channels/')
					? { id: 'dest_1', config: { url: 'https://n8n.example.test/webhook/abc/webhook' } }
					: { id: 'feed_1' },
		});
		await expect(hooks.checkExists.call(live as unknown as IHookFunctions)).resolves.toBe(true);

		const half = fakeContext({
			params: { event: 'mention' },
			staticData: {
				subscriptions: { production: { channelId: 'dest_1', alertId: 'feed_1', secret: SECRET } },
			},
			respond: (call) => {
				if (call.method === 'GET' && call.url.includes('/alerts/')) return httpError(404);
				if (call.method === 'GET')
					return { id: 'dest_1', config: { url: 'https://n8n.example.test/webhook/abc/webhook' } };
				return undefined;
			},
		});
		await expect(hooks.checkExists.call(half as unknown as IHookFunctions)).resolves.toBe(false);
		expect(half.calls.filter((c) => c.method === 'DELETE')).toHaveLength(2);
		expect(sub(half).channelId).toBeUndefined();
	});
});

describe('MentioTrigger webhook', () => {
	const node = new MentioTrigger();
	const payload = {
		id: 'dlv_1',
		event: 'mention.matched',
		createdAt: '2026-11-22T10:00:00Z',
		alert: { id: 'feed_1', name: 'n8n' },
		data: { id: 'mm_1' },
	};
	const raw = JSON.stringify(payload);

	it('emits a delivery with a valid signature', async () => {
		const ts = Math.floor(Date.now() / 1000);
		const ctx = fakeContext({
			params: { output: 'data' },
			staticData: { subscriptions: { production: { secret: SECRET } } },
			body: payload,
			rawBody: Buffer.from(raw),
			headers: { 'x-mentions-timestamp': String(ts), 'x-mentions-signature-v2': sign(raw, ts) },
			respond: () => undefined,
		});
		const result = await node.webhook.call(ctx as unknown as IWebhookFunctions);
		expect(result.workflowData?.[0]?.[0]?.json).toMatchObject({
			id: 'mm_1',
			event: 'mention.matched',
			deliveryId: 'dlv_1',
		});
	});

	it('answers 401 and emits nothing on a bad signature', async () => {
		const ts = Math.floor(Date.now() / 1000);
		const ctx = fakeContext({
			params: { output: 'data' },
			staticData: { subscriptions: { production: { secret: SECRET } } },
			body: payload,
			rawBody: Buffer.from(raw),
			headers: {
				'x-mentions-timestamp': String(ts),
				'x-mentions-signature-v2': sign(raw, ts, 'wrong'),
			},
			respond: () => undefined,
		});
		const result = await node.webhook.call(ctx as unknown as IWebhookFunctions);
		expect(result).toEqual({ noWebhookResponse: true });
		expect(ctx.response.statusCode).toBe(401);
	});
});

describe('polling', () => {
	const at = (ms: number) => new Date(ms).toISOString();
	const now = Date.parse('2026-11-22T12:00:00Z');

	it('emits nothing on the first poll, then each scored new id once, oldest first', () => {
		const first = selectNew({
			items: [{ id: 'mm_old', createdAt: at(now - 60_000), classification: {} }],
			state: {},
			now,
			timeField: 'createdAt',
			ready: isScored,
		});
		expect(first.emit).toEqual([]);

		const later = now + 300_000;
		const second = selectNew({
			items: [
				{ id: 'mm_b', createdAt: at(later - 1_000), classification: null },
				{ id: 'mm_a', createdAt: at(later - 2_000), classification: { relevance: 80 } },
				{ id: 'mm_c', createdAt: at(later - 3_000), classification: { relevance: 60 } },
				{ id: 'mm_old', createdAt: at(now - 60_000), classification: {} },
			],
			state: first.state,
			now: later,
			timeField: 'createdAt',
			ready: isScored,
		});
		expect(second.emit.map((m) => m.id)).toEqual(['mm_c', 'mm_a']);

		// mm_b is scored now: emitted once, and nothing else again.
		const third = selectNew({
			items: [
				{ id: 'mm_b', createdAt: at(later - 1_000), classification: { relevance: 50 } },
				{ id: 'mm_a', createdAt: at(later - 2_000), classification: { relevance: 80 } },
			],
			state: second.state,
			now: later + 60_000,
			timeField: 'createdAt',
			ready: isScored,
		});
		expect(third.emit.map((m) => m.id)).toEqual(['mm_b']);
	});

	it('prunes ids older than the window it keeps', () => {
		const result = selectNew({
			items: [],
			state: {
				startedAt: now - 10 * 3_600_000,
				seen: { mm_1: now - 9 * 3_600_000, mm_2: now - 60_000 },
			},
			now,
			timeField: 'createdAt',
		});
		expect(Object.keys(result.state.seen ?? {})).toEqual(['mm_2']);
	});

	it('never re-emits an old mention still on the first page, hours later', () => {
		const start = now;
		const item = { id: 'mm_a', createdAt: at(start + 30 * 60_000), classification: {} };
		let state = selectNew({ items: [], state: {}, now: start, timeField: 'createdAt' }).state;
		const emitted: string[] = [];
		// A quiet workspace: the same mention tops the page on every poll for five hours.
		for (let t = start + 60 * 60_000; t <= start + 5 * 3_600_000; t += 15 * 60_000) {
			const r = selectNew({
				items: [item],
				state,
				now: t,
				timeField: 'createdAt',
				ready: isScored,
			});
			emitted.push(...r.emit.map((m) => String(m.id)));
			state = r.state;
		}
		expect(emitted).toEqual(['mm_a']);
	});

	it('a daily schedule still covers the whole day since the last poll', () => {
		const day = 24 * 3_600_000;
		const first = selectNew({ items: [], state: {}, now, timeField: 'createdAt' });
		const next = selectNew({
			items: [{ id: 'mm_morning', createdAt: at(now + 3 * 3_600_000), classification: {} }],
			state: first.state,
			now: now + day,
			timeField: 'createdAt',
			ready: isScored,
		});
		expect(next.emit.map((m) => m.id)).toEqual(['mm_morning']);
	});

	it('polls relevant mentions newest first with the filters', async () => {
		const ctx = fakeContext({
			params: { event: 'mention', everyMatch: false, filters: { platforms: ['reddit', 'x'] } },
			respond: () => ({ data: [], nextCursor: null }),
		});
		await expect(
			new MentioPollTrigger().poll.call(ctx as unknown as IPollFunctions),
		).resolves.toBeNull();
		expect(ctx.calls[0].url).toBe('https://api.example.test/v1/mentions');
		expect(ctx.calls[0].qs).toEqual({
			sort: 'newest',
			platforms: 'reddit,x',
			relevant: true,
			limit: 100,
		});
		expect(ctx.staticData.startedAt).toBeTypeOf('number');
	});
});

describe('Mentio action node', () => {
	const exec = (ctx: ReturnType<typeof fakeContext>) => ctx as unknown as IExecuteFunctions;

	it('searches mentions across cursor pages up to the limit', async () => {
		const pages: IDataObject[] = [
			{ data: [{ id: 'mm_1' }, { id: 'mm_2' }], nextCursor: 'c2' },
			{ data: [{ id: 'mm_3' }], nextCursor: null },
		];
		const ctx = fakeContext({
			params: {
				returnAll: false,
				limit: 3,
				filters: { range: '30d', intents: ['question'], relevant: true },
			},
			respond: () => pages.shift(),
		});
		const result = await runOperation(exec(ctx), 'mention', 'getAll', 0);
		expect((result as IDataObject[]).map((m) => m.id)).toEqual(['mm_1', 'mm_2', 'mm_3']);
		expect(ctx.calls[0].qs).toEqual({
			intents: 'question',
			relevant: true,
			range: '30d',
			limit: 3,
		});
		expect(ctx.calls[1].qs).toMatchObject({ cursor: 'c2', limit: 1 });
	});

	it('updates a mention with only the fields given, null clearing', async () => {
		const ctx = fakeContext({
			params: {
				mentionId: 'mm_1',
				updateFields: { status: 'done', labels: 'lead, hot', clearAssignee: true },
			},
			respond: (call) => ({ id: 'mm_1', ...(call.body as IDataObject) }),
		});
		await runOperation(exec(ctx), 'mention', 'update', 0);
		expect(ctx.calls[0]).toMatchObject({
			method: 'PATCH',
			url: 'https://api.example.test/v1/mentions/mm_1',
		});
		expect(ctx.calls[0].body).toEqual({
			status: 'done',
			labels: ['lead', 'hot'],
			assigneeId: null,
		});
	});

	it('creates a keyword with an idempotency key stable across retries of the item', async () => {
		const ctx = fakeContext({
			params: { term: 'acme', additionalFields: { kind: 'competitor', platforms: ['reddit'] } },
			respond: () => ({ id: 'kw_1' }),
		});
		await runOperation(exec(ctx), 'keyword', 'create', 0);
		await runOperation(exec(ctx), 'keyword', 'create', 0);
		expect(ctx.calls[0].body).toEqual({ term: 'acme', kind: 'competitor', platforms: ['reddit'] });
		const key = ctx.calls[0].headers?.['Idempotency-Key'];
		expect(key).toMatch(/^n8n:exec-1:[0-9a-f]{16}:keyword\.create:0$/);
		expect(ctx.calls[1].headers?.['Idempotency-Key']).toBe(key);
	});

	it('lists keywords by offset pages', async () => {
		const ctx = fakeContext({
			params: { returnAll: true, q: '' },
			respond: (call) =>
				call.qs?.offset === 0
					? { data: Array.from({ length: 100 }, (_, i) => ({ id: `kw_${i}` })), total: 101 }
					: { data: [{ id: 'kw_100' }], total: 101 },
		});
		const result = (await runOperation(exec(ctx), 'keyword', 'getAll', 0)) as IDataObject[];
		expect(result).toHaveLength(101);
		expect(ctx.calls.map((c) => c.qs?.offset)).toEqual([0, 100]);
	});

	it('starts a search and reads the analytics summary', async () => {
		const ctx = fakeContext({
			params: {
				term: 'mentio',
				range: '24h',
				additionalFields: {},
				options: { compare: true, keywordIds: 'kw_1' },
			},
			respond: () => ({ id: 'srch_1' }),
		});
		await runOperation(exec(ctx), 'search', 'start', 0);
		expect(ctx.calls[0]).toMatchObject({
			method: 'POST',
			url: 'https://api.example.test/v1/searches',
			body: { term: 'mentio', range: '24h' },
		});
		await runOperation(exec(ctx), 'analytics', 'summary', 0);
		expect(ctx.calls[1].qs).toEqual({ range: '24h', keywordIds: 'kw_1', compare: true });
	});
});
