import type {
	IDataObject,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IPollFunctions,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

import {
	ATTENTION_EVENT_OPTIONS,
	INTENT_OPTIONS,
	mentioApiRequest,
	PLATFORM_OPTIONS,
	SENTIMENT_OPTIONS,
	toList,
} from '../Mentio/GenericFunctions';

/**
 * A mention is listed the moment it matches and scored seconds to minutes
 * later, so the poll re-reads this window and emits each id once, when it is
 * scored, instead of moving a cursor past mentions still waiting.
 */
export const POLL_LOOKBACK_MS = 2 * 60 * 60 * 1000;
/** Pages of 100 read per poll at most: a burst past this is cut, never a runaway poll. */
export const POLL_MAX_PAGES = 10;

export interface PollState {
	/** When the trigger started listening; nothing older is emitted. */
	startedAt?: number;
	/** When the previous poll ran. */
	lastPollAt?: number;
	/** Ids already emitted (or present at the start), with their time in ms. */
	seen?: Record<string, number>;
}

function timeOf(item: IDataObject, field: string): number {
	const value = item[field];
	const ms = typeof value === 'string' ? Date.parse(value) : NaN;
	return Number.isFinite(ms) ? ms : 0;
}

/**
 * The oldest time this poll considers: the lookback before the PREVIOUS poll
 * (so a daily schedule still covers its whole day), never before the start.
 * It only moves forward, so an item older than it was either emitted already
 * or is not news, and `seen` needs to remember only what is newer.
 */
export function pollWatermark(state: PollState, now: number): number {
	const startedAt = state.startedAt ?? now;
	return Math.max(startedAt, (state.lastPollAt ?? now) - POLL_LOOKBACK_MS);
}

/**
 * Picks what to emit from the newest-first items of this poll and returns the
 * next state. `ready` says whether an item can be emitted yet (a mention once
 * scored); an item not ready is left unseen so a later poll emits it.
 */
export function selectNew(args: {
	items: IDataObject[];
	state: PollState;
	now: number;
	timeField: string;
	ready?: (item: IDataObject) => boolean;
}): { emit: IDataObject[]; state: PollState } {
	const { items, now, timeField } = args;
	const ready = args.ready ?? (() => true);
	const seen: Record<string, number> = { ...(args.state.seen ?? {}) };
	const emit: IDataObject[] = [];
	const first = args.state.startedAt === undefined;
	const startedAt = args.state.startedAt ?? now;
	const watermark = pollWatermark(args.state, now);
	for (const item of items) {
		const id = typeof item.id === 'string' ? item.id : undefined;
		if (!id || seen[id] !== undefined) continue;
		const at = timeOf(item, timeField);
		// Present before the trigger started, or older than this poll's window: never news.
		if (first || at < watermark) continue;
		if (!ready(item)) continue;
		seen[id] = at;
		emit.push(item);
	}
	// The next poll's window starts at or after this one's, so older ids can go.
	const nextWatermark = pollWatermark({ startedAt, lastPollAt: now }, now);
	for (const [id, at] of Object.entries(seen))
		if (at < Math.min(watermark, nextWatermark)) delete seen[id];
	// Oldest first, the order things happened in.
	emit.reverse();
	return { emit, state: { startedAt, lastPollAt: now, seen } };
}

export const isScored = (item: IDataObject): boolean =>
	item.classification !== null && item.classification !== undefined;

export class MentioPollTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Mentio Polling Trigger',
		name: 'mentioPollTrigger',
		icon: { light: 'file:../Mentio/mentio.svg', dark: 'file:../Mentio/mentio.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["event"]}}',
		description:
			'Checks Mentio on a schedule for new mentions or attention items, for an n8n that webhooks cannot reach',
		defaults: { name: 'Mentio Polling Trigger' },
		polling: true,
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'mentioApi', required: true }],
		properties: [
			{
				displayName:
					'Prefer the Mentio Trigger, which receives each mention the moment it is scored. Use this one when Mentio cannot reach your n8n over the internet.',
				name: 'notice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Trigger On',
				name: 'event',
				type: 'options',
				default: 'mention',
				options: [
					{
						name: 'New Mention',
						value: 'mention',
						description: 'A new mention, once the classifier scored it',
					},
					{ name: 'Attention Item', value: 'attention', description: 'A new attention item' },
				],
			},
			{
				displayName: 'Every Match',
				name: 'everyMatch',
				type: 'boolean',
				default: false,
				description:
					'Whether to also emit the matches the classifier scored as noise. Off: relevant mentions only.',
				displayOptions: { show: { event: ['mention'] } },
			},
			{
				displayName: 'Filters',
				name: 'filters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { event: ['mention'] } },
				options: [
					{
						displayName: 'Intents',
						name: 'intents',
						type: 'multiOptions',
						default: [],
						options: INTENT_OPTIONS,
					},
					{
						displayName: 'Keyword IDs',
						name: 'keywordIds',
						type: 'string',
						default: '',
						placeholder: 'kw_..., kw_...',
						description: 'Only these keywords, comma-separated',
					},
					{
						displayName: 'Platforms',
						name: 'platforms',
						type: 'multiOptions',
						default: [],
						options: PLATFORM_OPTIONS,
					},
					{
						displayName: 'Sentiments',
						name: 'sentiments',
						type: 'multiOptions',
						default: [],
						options: SENTIMENT_OPTIONS,
					},
					{
						displayName: 'View ID',
						name: 'viewId',
						type: 'string',
						default: '',
						placeholder: 'vw_...',
						description: 'Only mentions in this saved view',
					},
				],
			},
			{
				displayName: 'Attention Events',
				name: 'attentionEvents',
				type: 'multiOptions',
				default: [],
				options: ATTENTION_EVENT_OPTIONS,
				description: 'Only these kinds. Empty: every kind.',
				displayOptions: { show: { event: ['attention'] } },
			},
		],
	};

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		const event = this.getNodeParameter('event') as string;
		const manual = this.getMode() === 'manual';
		const state = this.getWorkflowStaticData('node') as PollState;
		const now = Date.now();

		let items: IDataObject[];
		let timeField: string;
		let ready: ((item: IDataObject) => boolean) | undefined;
		if (event === 'attention') {
			const kinds = toList(this.getNodeParameter('attentionEvents', []));
			const page = await mentioApiRequest.call(this, 'GET', '/v1/attention', undefined, {
				status: 'all',
				limit: 50,
			});
			items = (Array.isArray(page.data) ? (page.data as IDataObject[]) : []).filter(
				(item) => !kinds.length || kinds.includes(String(item.kind)),
			);
			timeField = 'openedAt';
		} else {
			const filters = this.getNodeParameter('filters', {}) as IDataObject;
			const qs: IDataObject = {
				sort: 'newest',
				keywordIds: toList(filters.keywordIds),
				platforms: toList(filters.platforms),
				sentiments: toList(filters.sentiments),
				intents: toList(filters.intents),
				viewId: filters.viewId,
			};
			if (!(this.getNodeParameter('everyMatch', false) as boolean)) qs.relevant = true;
			items = [];
			let cursor: string | undefined;
			for (let pageNo = 0; pageNo < (manual ? 1 : POLL_MAX_PAGES); pageNo++) {
				const page = await mentioApiRequest.call(this, 'GET', '/v1/mentions', undefined, {
					...qs,
					limit: manual ? 10 : 100,
					cursor,
				});
				const data = Array.isArray(page.data) ? (page.data as IDataObject[]) : [];
				items.push(...data);
				cursor =
					typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
				const oldest = data[data.length - 1];
				if (!cursor || !oldest || timeOf(oldest, 'createdAt') < pollWatermark(state, now)) break;
			}
			timeField = 'createdAt';
			ready = isScored;
		}

		if (manual) {
			const sample = items.filter(ready ?? (() => true)).slice(0, 1);
			return sample.length ? [this.helpers.returnJsonArray(sample)] : null;
		}

		const result = selectNew({ items, state, now, timeField, ready });
		state.startedAt = result.state.startedAt;
		state.lastPollAt = result.state.lastPollAt;
		state.seen = result.state.seen;
		return result.emit.length ? [this.helpers.returnJsonArray(result.emit)] : null;
	}
}
