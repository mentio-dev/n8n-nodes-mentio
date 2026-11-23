import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import {
	idempotencyKeyFor,
	INTENT_OPTIONS,
	mentioApiRequest,
	mentioApiRequestAllItems,
	PLATFORM_OPTIONS,
	SENTIMENT_OPTIONS,
	toList,
	toNodeError,
} from './GenericFunctions';

const RANGE_OPTIONS = [
	{ name: 'Last 7 Days', value: '7d' },
	{ name: 'Last 30 Days', value: '30d' },
	{ name: 'Last 90 Days', value: '90d' },
	{ name: 'Last 365 Days', value: '365d' },
];

const KIND_OPTIONS = [
	{ name: 'Brand', value: 'brand', description: 'Your own product or company' },
	{ name: 'Competitor', value: 'competitor' },
	{ name: 'Topic', value: 'topic', description: 'A subject, not a name' },
];

const STATUS_OPTIONS = [
	{ name: 'Done', value: 'done' },
	{ name: 'Ignored', value: 'ignored' },
	{ name: 'Open', value: 'open' },
];

const show = (resource: string, operation: string[]) => ({
	show: { resource: [resource], operation },
});

const returnAllAndLimit = (resource: string, operation: string): INodeProperties[] => [
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: show(resource, [operation]),
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 50,
		description: 'Max number of results to return',
		displayOptions: { show: { resource: [resource], operation: [operation], returnAll: [false] } },
	},
];

const mentionIdField = (operation: string): INodeProperties => ({
	displayName: 'Mention ID',
	name: 'mentionId',
	type: 'string',
	required: true,
	default: '',
	placeholder: 'mm_...',
	displayOptions: show('mention', [operation]),
});

const keywordFields = (operation: 'create' | 'update'): INodeProperties[] => [
	{
		displayName: operation === 'create' ? 'Additional Fields' : 'Update Fields',
		name: operation === 'create' ? 'additionalFields' : 'updateFields',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: show('keyword', [operation]),
		options: [
			{
				displayName: 'Company Context',
				name: 'context',
				type: 'string',
				typeOptions: { rows: 3 },
				default: '',
				description: 'What the classifier should know about this term to judge relevance',
			},
			{
				displayName: 'Group ID',
				name: 'groupId',
				type: 'string',
				default: '',
				placeholder: 'grp_...',
			},
			{
				displayName: 'Kind',
				name: 'kind',
				type: 'options',
				default: 'brand',
				options: KIND_OPTIONS,
			},
			...(operation === 'update'
				? ([
						{
							displayName: 'Paused',
							name: 'muted',
							type: 'boolean',
							default: false,
							description: 'Whether the keyword is paused (no polling, matching or charge)',
						},
						{
							displayName: 'Term',
							name: 'term',
							type: 'string',
							default: '',
							description:
								'Rename the keyword. The new term is read from now on, with no look-back.',
						},
					] as INodeProperties[])
				: []),
			{
				displayName: 'Platforms',
				name: 'platforms',
				type: 'multiOptions',
				default: [],
				options: PLATFORM_OPTIONS.filter(
					(p) => !['appstore', 'googleplay', 'trustpilot', 'googlemaps', 'rss'].includes(p.value),
				),
				description: 'Where to search for the term. Empty: every platform.',
			},
		],
	},
];

export class Mentio implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Mentio',
		name: 'mentio',
		icon: { light: 'file:mentio.svg', dark: 'file:mentio.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Search and triage mentions, manage keywords, run searches and read analytics in Mentio',
		defaults: { name: 'Mentio' },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [{ name: 'mentioApi', required: true }],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				default: 'mention',
				options: [
					{ name: 'Analytic', value: 'analytics' },
					{ name: 'Keyword', value: 'keyword' },
					{ name: 'Mention', value: 'mention' },
					{ name: 'Search', value: 'search' },
				],
			},

			// ---------------- mention
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				default: 'getAll',
				displayOptions: { show: { resource: ['mention'] } },
				options: [
					{
						name: 'Get',
						value: 'get',
						action: 'Get a mention',
						description: 'Get one mention by ID',
					},
					{
						name: 'Get Many',
						value: 'getAll',
						action: 'Get many mentions',
						description: 'Search mentions with filters, newest first',
					},
					{
						name: 'Update',
						value: 'update',
						action: 'Update a mention',
						description: 'Set the status, labels, assignee or a note',
					},
				],
			},
			mentionIdField('get'),
			mentionIdField('update'),
			...returnAllAndLimit('mention', 'getAll'),
			{
				displayName: 'Filters',
				name: 'filters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: show('mention', ['getAll']),
				options: [
					{
						displayName: 'From',
						name: 'from',
						type: 'dateTime',
						default: '',
						description: 'Posts published at or after this',
					},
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
						description: 'Comma-separated',
					},
					{
						displayName: 'Labels',
						name: 'labels',
						type: 'string',
						default: '',
						description: 'Only mentions carrying any of these labels, comma-separated',
					},
					{
						displayName: 'Platforms',
						name: 'platforms',
						type: 'multiOptions',
						default: [],
						options: PLATFORM_OPTIONS,
					},
					{
						displayName: 'Range',
						name: 'range',
						type: 'options',
						default: '7d',
						options: RANGE_OPTIONS,
					},
					{
						displayName: 'Relevant Only',
						name: 'relevant',
						type: 'boolean',
						default: true,
						description: 'Whether to return only mentions the classifier judged relevant',
					},
					{
						displayName: 'Search Text',
						name: 'q',
						type: 'string',
						default: '',
						description: "Substring of the post text or the author's name",
					},
					{
						displayName: 'Sentiments',
						name: 'sentiments',
						type: 'multiOptions',
						default: [],
						options: SENTIMENT_OPTIONS,
					},
					{
						displayName: 'Sort',
						name: 'sort',
						type: 'options',
						default: 'newest',
						options: [
							{ name: 'Engagement', value: 'engagement' },
							{ name: 'Newest', value: 'newest' },
							{ name: 'Priority', value: 'priority' },
							{ name: 'Reach', value: 'reach' },
						],
					},
					{
						displayName: 'Status',
						name: 'status',
						type: 'options',
						default: 'open',
						options: STATUS_OPTIONS,
					},
					{
						displayName: 'To',
						name: 'to',
						type: 'dateTime',
						default: '',
						description: 'Posts published at or before this',
					},
					{
						displayName: 'View ID',
						name: 'viewId',
						type: 'string',
						default: '',
						placeholder: 'vw_...',
					},
				],
			},
			{
				displayName: 'Update Fields',
				name: 'updateFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: show('mention', ['update']),
				options: [
					{
						displayName: 'Assignee ID',
						name: 'assigneeId',
						type: 'string',
						default: '',
						description: 'A member user ID. Send an empty value with Clear Assignee to unassign.',
					},
					{
						displayName: 'Clear Assignee',
						name: 'clearAssignee',
						type: 'boolean',
						default: false,
						description: 'Whether to remove the assignee',
					},
					{
						displayName: 'Labels',
						name: 'labels',
						type: 'string',
						default: '',
						description: 'Replaces every label on the mention, comma-separated. Empty clears them.',
					},
					{
						displayName: 'Note',
						name: 'note',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
					},
					{
						displayName: 'Status',
						name: 'status',
						type: 'options',
						default: 'done',
						options: STATUS_OPTIONS,
					},
				],
			},

			// ---------------- keyword
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				default: 'getAll',
				displayOptions: { show: { resource: ['keyword'] } },
				options: [
					{
						name: 'Create',
						value: 'create',
						action: 'Create a keyword',
						description: 'Track a new term; it also reads the last 30 days once',
					},
					{ name: 'Get Many', value: 'getAll', action: 'Get many keywords' },
					{ name: 'Update', value: 'update', action: 'Update a keyword' },
				],
			},
			{
				displayName: 'Term',
				name: 'term',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'your product name',
				description:
					'The word or phrase to track, 2 to 80 characters. Wrap it in double quotes for the exact phrase only.',
				displayOptions: show('keyword', ['create']),
			},
			...keywordFields('create'),
			{
				displayName: 'Keyword ID',
				name: 'keywordId',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'kw_...',
				displayOptions: show('keyword', ['update']),
			},
			...keywordFields('update'),
			...returnAllAndLimit('keyword', 'getAll'),
			{
				displayName: 'Search Text',
				name: 'q',
				type: 'string',
				default: '',
				description: 'Only keywords whose term contains this',
				displayOptions: show('keyword', ['getAll']),
			},

			// ---------------- search
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				default: 'start',
				displayOptions: { show: { resource: ['search'] } },
				options: [
					{
						name: 'Get',
						value: 'get',
						action: 'Get a search',
						description: 'Read its status and per-platform progress',
					},
					{ name: 'Get Results', value: 'getResults', action: 'Get the results of a search' },
					{
						name: 'Start',
						value: 'start',
						action: 'Start a search',
						description:
							'Search a term once, without a keyword: up to 25 scored results a platform, billed per result',
					},
				],
			},
			{
				displayName: 'Term',
				name: 'term',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('search', ['start']),
			},
			{
				displayName: 'Range',
				name: 'range',
				type: 'options',
				default: '7d',
				options: [
					{ name: 'Last 24 Hours', value: '24h' },
					{ name: 'Last 7 Days', value: '7d' },
					{ name: 'Last 30 Days', value: '30d' },
				],
				displayOptions: show('search', ['start']),
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: show('search', ['start']),
				options: [
					{
						displayName: 'Context',
						name: 'context',
						type: 'string',
						default: '',
						description: 'A hint for the classifier',
					},
					{
						displayName: 'Kind',
						name: 'kind',
						type: 'options',
						default: 'topic',
						options: KIND_OPTIONS,
					},
					{
						displayName: 'Platforms',
						name: 'platforms',
						type: 'multiOptions',
						default: [],
						options: PLATFORM_OPTIONS,
					},
				],
			},
			{
				displayName: 'Search ID',
				name: 'searchId',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'srch_...',
				displayOptions: show('search', ['get', 'getResults']),
			},
			...returnAllAndLimit('search', 'getResults'),
			{
				displayName: 'Minimum Relevance',
				name: 'minRelevance',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 100 },
				default: 0,
				displayOptions: show('search', ['getResults']),
			},

			// ---------------- analytics
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				default: 'summary',
				displayOptions: { show: { resource: ['analytics'] } },
				options: [
					{
						name: 'Get Summary',
						value: 'summary',
						action: 'Get the analytics summary',
						description:
							'Matched and relevant mentions, sentiment, buying intent and reach over a window',
					},
				],
			},
			{
				displayName: 'Range',
				name: 'range',
				type: 'options',
				default: '7d',
				options: RANGE_OPTIONS,
				displayOptions: show('analytics', ['summary']),
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: show('analytics', ['summary']),
				options: [
					{
						displayName: 'Compare',
						name: 'compare',
						type: 'boolean',
						default: false,
						description: 'Whether to add the same numbers for the window before',
					},
					{
						displayName: 'Keyword IDs',
						name: 'keywordIds',
						type: 'string',
						default: '',
						description: 'Comma-separated',
					},
					{
						displayName: 'Platforms',
						name: 'platforms',
						type: 'multiOptions',
						default: [],
						options: PLATFORM_OPTIONS,
					},
					{
						displayName: 'Timezone',
						name: 'timezone',
						type: 'string',
						default: '',
						placeholder: 'Europe/Madrid',
						description: 'IANA zone the days are cut in',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const out: INodeExecutionData[] = [];
		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				const result = await runOperation(this, resource, operation, i);
				const rows = Array.isArray(result) ? result : [result];
				out.push(...rows.map((json) => ({ json, pairedItem: { item: i } })));
			} catch (error) {
				if (this.continueOnFail()) {
					out.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
					continue;
				}
				throw toNodeError(this.getNode(), error);
			}
		}
		return [out];
	}
}

const enc = (id: string) => encodeURIComponent(id.trim());

/** One operation on one item; exported for the tests. */
export async function runOperation(
	ctx: IExecuteFunctions,
	resource: string,
	operation: string,
	i: number,
): Promise<IDataObject | IDataObject[]> {
	const param = <T>(name: string, fallback?: T) => ctx.getNodeParameter(name, i, fallback) as T;
	const limitOf = () =>
		param<boolean>('returnAll', false) ? undefined : param<number>('limit', 50);

	if (resource === 'mention') {
		if (operation === 'get')
			return mentioApiRequest.call(ctx, 'GET', `/v1/mentions/${enc(param<string>('mentionId'))}`);
		if (operation === 'getAll') {
			const f = param<IDataObject>('filters', {});
			const qs: IDataObject = {
				keywordIds: toList(f.keywordIds),
				platforms: toList(f.platforms),
				sentiments: toList(f.sentiments),
				intents: toList(f.intents),
				labels: toList(f.labels),
				status: f.status,
				relevant: f.relevant,
				q: f.q,
				range: f.from || f.to ? undefined : f.range,
				from: f.from,
				to: f.to,
				sort: f.sort,
				viewId: f.viewId,
			};
			return mentioApiRequestAllItems.call(ctx, '/v1/mentions', qs, limitOf());
		}
		if (operation === 'update') {
			const u = param<IDataObject>('updateFields', {});
			const body: IDataObject = {};
			if (u.status) body.status = u.status;
			if (u.labels !== undefined) body.labels = toList(u.labels);
			if (u.note !== undefined) body.note = u.note === '' ? null : u.note;
			if (u.clearAssignee) body.assigneeId = null;
			else if (u.assigneeId) body.assigneeId = u.assigneeId;
			if (!Object.keys(body).length)
				throw new NodeOperationError(ctx.getNode(), 'Add at least one field to update', {
					itemIndex: i,
				});
			return mentioApiRequest.call(
				ctx,
				'PATCH',
				`/v1/mentions/${enc(param<string>('mentionId'))}`,
				body,
			);
		}
	}

	if (resource === 'keyword') {
		if (operation === 'getAll') {
			const limit = limitOf();
			const all: IDataObject[] = [];
			// An offset list: { data, total }; pages of 100 until the limit or the end.
			for (let offset = 0; ; ) {
				const pageSize = limit === undefined ? 100 : Math.min(100, limit - all.length);
				const page = await mentioApiRequest.call(ctx, 'GET', '/v1/keywords', undefined, {
					q: param<string>('q', ''),
					limit: pageSize,
					offset,
				});
				const data = Array.isArray(page.data) ? (page.data as IDataObject[]) : [];
				all.push(...data);
				offset += data.length;
				const total = typeof page.total === 'number' ? page.total : offset;
				if (!data.length || offset >= total || (limit !== undefined && all.length >= limit)) break;
			}
			return limit === undefined ? all : all.slice(0, limit);
		}
		const fields = param<IDataObject>(
			operation === 'create' ? 'additionalFields' : 'updateFields',
			{},
		);
		const body: IDataObject = {};
		if (fields.kind) body.kind = fields.kind;
		if (fields.context !== undefined) body.context = fields.context === '' ? null : fields.context;
		if (fields.groupId) body.groupId = fields.groupId;
		const platforms = toList(fields.platforms);
		if (platforms.length) body.platforms = platforms;
		if (operation === 'create') {
			body.term = param<string>('term');
			return mentioApiRequest.call(ctx, 'POST', '/v1/keywords', body, undefined, {
				idempotencyKey: idempotencyKeyFor(ctx, i, 'keyword.create'),
			});
		}
		if (operation === 'update') {
			if (fields.term) body.term = fields.term;
			if (fields.muted !== undefined) body.muted = fields.muted;
			if (!Object.keys(body).length)
				throw new NodeOperationError(ctx.getNode(), 'Add at least one field to update', {
					itemIndex: i,
				});
			return mentioApiRequest.call(
				ctx,
				'PATCH',
				`/v1/keywords/${enc(param<string>('keywordId'))}`,
				body,
			);
		}
	}

	if (resource === 'search') {
		if (operation === 'start') {
			const extra = param<IDataObject>('additionalFields', {});
			const body: IDataObject = {
				term: param<string>('term'),
				range: param<string>('range', '7d'),
			};
			if (extra.kind) body.kind = extra.kind;
			if (extra.context) body.context = extra.context;
			const platforms = toList(extra.platforms);
			if (platforms.length) body.platforms = platforms;
			return mentioApiRequest.call(ctx, 'POST', '/v1/searches', body, undefined, {
				idempotencyKey: idempotencyKeyFor(ctx, i, 'search.start'),
			});
		}
		if (operation === 'get')
			return mentioApiRequest.call(ctx, 'GET', `/v1/searches/${enc(param<string>('searchId'))}`);
		if (operation === 'getResults') {
			const minRelevance = param<number>('minRelevance', 0);
			return mentioApiRequestAllItems.call(
				ctx,
				`/v1/searches/${enc(param<string>('searchId'))}/results`,
				{ minRelevance: minRelevance > 0 ? minRelevance : undefined },
				limitOf(),
			);
		}
	}

	if (resource === 'analytics' && operation === 'summary') {
		const o = param<IDataObject>('options', {});
		return mentioApiRequest.call(ctx, 'GET', '/v1/analytics/summary', undefined, {
			range: param<string>('range', '7d'),
			keywordIds: toList(o.keywordIds),
			platforms: toList(o.platforms),
			compare: o.compare ? true : undefined,
			timezone: o.timezone,
		});
	}

	throw new NodeOperationError(ctx.getNode(), `Unsupported operation ${resource}.${operation}`, {
		itemIndex: i,
	});
}
